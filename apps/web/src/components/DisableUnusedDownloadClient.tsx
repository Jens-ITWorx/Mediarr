import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

function PrepareDedicatedDeluge({ clientId, revision }: { clientId: string; revision: string }) {
  const queryClient = useQueryClient();
  const write = useSettingsWrite(`client:${clientId}`);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!write.readReady || write.pending || write.uncertain || prepared) return;
    const form = event.currentTarget;
    const body = new FormData(form);
    setError(null);
    try {
      await write.request(`/download-clients/${clientId}/prepare-deluge-replacement`, {
        method: "POST",
        body: JSON.stringify({
          host: body.get("host"),
          port: Number(body.get("port")),
          directory: body.get("directory"),
          password: body.get("password"),
          expectedRevision: revision,
        }),
      }, (value): value is { id: string } => !!value && typeof value === "object" &&
        "id" in value && typeof value.id === "string" && /^[a-f0-9-]{36}$/i.test(value.id));
      form.reset();
      setPrepared(true);
      await queryClient.invalidateQueries({ queryKey: ["download-clients"] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("disableUnusedDownloadClient.theRequestDidNotComplete"));
    }
  };

  if (prepared) return <p role="status" className="mt-4 text-ui text-success">{t("dedicatedDeluge.prepared")}</p>;
  const fieldClass = "block w-full rounded border border-rule bg-canvas px-2 py-1 text-ink";
  return (
    <details className="mt-4">
      <summary className="cursor-pointer text-ui text-ink">{t("dedicatedDeluge.prepare")}</summary>
      <form onSubmit={submit} className="mt-2 max-w-md space-y-2">
        <label className="block text-ui">{t("dedicatedDeluge.host")}<input name="host" required className={fieldClass} /></label>
        <label className="block text-ui">{t("dedicatedDeluge.port")}<input name="port" type="number" min={1} max={65535} defaultValue={8112} required className={fieldClass} /></label>
        <label className="block text-ui">{t("dedicatedDeluge.directory")}<input name="directory" required className={fieldClass} /></label>
        <label className="block text-ui">{t("dedicatedDeluge.password")}<input name="password" type="password" autoComplete="new-password" required className={fieldClass} /></label>
        <Button type="submit" variant="secondary" disabled={!write.readReady || write.pending || write.uncertain}>{t("dedicatedDeluge.verifyAndRegister")}</Button>
        {error ? <p role="alert" className="text-ui text-danger">{error}</p> : null}
      </form>
    </details>
  );
}

interface ClientIdentity {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
}

interface RetirementSnapshot {
  clientId: string;
  name: string;
  kind: string;
  enabled: boolean;
  revision: string;
  canDisable: boolean;
  blockReason: string | null;
}

const BLOCK_REASONS = new Set([
  "observe_required",
  "running_jobs",
  "active_grabs",
  "owned_torrents",
  "active_claims",
]);
const activeWrites = new Set<string>();
const writeListeners = new Set<(clientId: string) => void>();

function notifyWriteState(clientId: string): void {
  for (const listener of writeListeners) listener(clientId);
}

function sameIdentity(snapshot: RetirementSnapshot, client: ClientIdentity): boolean {
  return (
    snapshot.clientId === client.id &&
    snapshot.name === client.name &&
    snapshot.kind === client.kind &&
    snapshot.enabled === client.enabled
  );
}

function parseSnapshot(value: unknown, client: ClientIdentity): RetirementSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(t("disableUnusedDownloadClient.theServerReturnedAnInvalid"));
  }
  const snapshot = value as Record<string, unknown>;
  const expectedKeys = [
    "blockReason",
    "canDisable",
    "clientId",
    "enabled",
    "kind",
    "name",
    "revision",
  ];
  if (
    Object.keys(snapshot).sort().join("|") !== expectedKeys.join("|") ||
    typeof snapshot.clientId !== "string" ||
    typeof snapshot.name !== "string" ||
    typeof snapshot.kind !== "string" ||
    typeof snapshot.enabled !== "boolean" ||
    typeof snapshot.revision !== "string" ||
    !/^[0-9a-f]{64}$/.test(snapshot.revision) ||
    typeof snapshot.canDisable !== "boolean" ||
    (snapshot.blockReason !== null && typeof snapshot.blockReason !== "string") ||
    (typeof snapshot.blockReason === "string" && !BLOCK_REASONS.has(snapshot.blockReason)) ||
    snapshot.canDisable !== (snapshot.blockReason === null)
  ) {
    throw new Error(t("disableUnusedDownloadClient.theServerReturnedAnInvalid"));
  }
  const parsed = snapshot as unknown as RetirementSnapshot;
  if (!sameIdentity(parsed, client)) {
    throw new Error(
      t("disableUnusedDownloadClient.theClientChangedSinceSettings")
    );
  }
  return parsed;
}

function displayBlockReason(reason: string): string {
  const copy: Record<string, string> = {
    observe_required: t("residual.observe_mode_is_no_longer_active_7a03a0"),
    running_jobs: t("residual.mediarr_background_work_is_still_running_940201"),
    active_grabs: t("residual.this_client_still_has_active_or_unfinished_grabs_e07080"),
    owned_torrents: t("residual.this_client_still_owns_torrent_records_72377d"),
    active_claims: t("residual.this_client_still_has_active_ownership_claims_df86fd"),
  };
  return copy[reason] ?? t("disableUnusedDownloadClient.theServerHasNotConfirmed");
}

/** Review and disable an unused client without deleting its retained configuration or history. */
export function DisableUnusedDownloadClient({ client }: { client: ClientIdentity }) {
  const queryClient = useQueryClient();
  const read = useSettingsClientRead(), write = useSettingsWrite(`client:${client.id}`);
  const readAbort = useRef<AbortController | null>(null);
  const lifecycle = useRef(0);
  const mounted = useRef(false);
  const submitting = useRef(false);
  const identity = `${client.id}|${client.name}|${client.kind}|${client.enabled}`;
  const identityRef = useRef(identity);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [writing, setWriting] = useState(false);
  const [sharedWrite, setSharedWrite] = useState(() => activeWrites.has(client.id));
  const [preview, setPreview] = useState<RetirementSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [completed, setCompleted] = useState(false);

  useEffect(() => () => readAbort.current?.abort(), []);
  useEffect(() => {
    mounted.current = true;
    const updateWriteState = (clientId: string): void => {
      if (clientId === client.id) setSharedWrite(activeWrites.has(client.id));
    };
    writeListeners.add(updateWriteState);
    setSharedWrite(activeWrites.has(client.id));
    return () => {
      mounted.current = false;
      lifecycle.current += 1;
      writeListeners.delete(updateWriteState);
    };
  }, [client.id]);

  useEffect(() => {
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    lifecycle.current += 1;
    setOpen(false);
    setLoading(false);
    setPreview(null);
    setError(t("residual.the_client_changed_refresh_settings_then_review_it_a_b7e617"));
    setStale(true);
    setCompleted(false);
  }, [identity]);

  const isCurrent = (token: number): boolean =>
    mounted.current && lifecycle.current === token && identityRef.current === identity;

  const loadReview = async (token: number): Promise<void> => {
    setLoading(true);
    setError(null);
    setStale(false);
    setPreview(null);
    setCompleted(false);
    try {
      readAbort.current?.abort(); const controller = new AbortController(); readAbort.current = controller;
      const response = await read.read<unknown>(`/download-clients/${client.id}/disable-unused`, controller.signal);
      if (!isCurrent(token)) return;
      setPreview(parseSnapshot(response, client));
    } catch (cause) {
      if (!isCurrent(token)) return;
      const message = cause instanceof Error ? cause.message : t("disableUnusedDownloadClient.couldNotLoadTheCurrent");
      setError(message);
      setStale(true);
      if (message.startsWith(t("residual.the_client_changed_since_settings_loaded_0baa15"))) {
        void queryClient.invalidateQueries({ queryKey: ["download-clients"] });
      }
    } finally {
      if (isCurrent(token)) setLoading(false);
    }
  };

  const openReview = (): void => {
    if (activeWrites.has(client.id)) {
      setOpen(true);
      setPreview(null);
      setError(
        t("residual.a_disable_request_for_this_client_is_still_in_progre_8a94ef")
      );
      setStale(true);
      return;
    }
    const token = ++lifecycle.current;
    setOpen(true);
    setCompleted(false);
    setStale(false);
    setError(null);
    void loadReview(token);
  };

  const closeReview = (): void => {
    if (writing || sharedWrite || write.pending || write.uncertain) return;
    readAbort.current?.abort();
    lifecycle.current += 1;
    setOpen(false);
    setLoading(false);
    setPreview(null);
    setError(null);
    setStale(false);
    setCompleted(false);
  };

  // A fresh read is how an uncertain acknowledgement gets reviewed; Confirm stays blocked meanwhile.
  const refreshReview = (): void => {
    if (!open || activeWrites.has(client.id) || write.pending) return;
    const token = ++lifecycle.current;
    void loadReview(token);
  };

  const confirmDisable = (): void => {
    if (
      !write.readReady || write.uncertain ||
      submitting.current ||
      activeWrites.has(client.id) ||
      !open ||
      !preview ||
      !preview.canDisable ||
      stale ||
      !sameIdentity(preview, client)
    ) {
      return;
    }
    submitting.current = true;
    activeWrites.add(client.id);
    notifyWriteState(client.id);
    setWriting(true);
    setError(null);
    const token = lifecycle.current;
    const expectedRevision = preview.revision;

    void (async () => {
      try {
        const currentSession = await api<{ user?: { role?: unknown } }>("/auth/session");
        if (!isCurrent(token)) return;
        const currentObserve = await api<{ observe?: unknown }>("/operations/observe");
        if (!isCurrent(token)) return;
        const currentClients = await api<{ clients?: unknown }>("/download-clients");
        if (!isCurrent(token)) return;
        const rows = Array.isArray(currentClients.clients) ? currentClients.clients : [];
        const currentClient = rows.find(
          (row): row is ClientIdentity =>
            Boolean(row) &&
            typeof row === "object" &&
            (row as Record<string, unknown>).id === client.id &&
            typeof (row as Record<string, unknown>).name === "string" &&
            typeof (row as Record<string, unknown>).kind === "string" &&
            typeof (row as Record<string, unknown>).enabled === "boolean"
        );
        if (currentSession.user?.role !== "admin") {
          throw new Error(t("disableUnusedDownloadClient.administratorAccessChangedNoRequest"));
        }
        if (currentObserve.observe !== true) {
          throw new Error(t("disableUnusedDownloadClient.observeModeIsNoLonger"));
        }
        if (!currentClient?.enabled || !sameIdentity(preview, currentClient)) {
          throw new Error(
            t("disableUnusedDownloadClient.theClientChangedRefreshSettings")
          );
        }
        const result = await write.request(`/download-clients/${client.id}/disable-unused`, {
          method: "POST",
          body: JSON.stringify({ expectedRevision }),
        }, (value): value is { clientId: string; disabled: true } => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join("|") === "clientId|disabled" && "clientId" in value && value.clientId === client.id && "disabled" in value && value.disabled === true);
        if (
          !result ||
          typeof result !== "object" ||
          Array.isArray(result) ||
          Object.keys(result as Record<string, unknown>)
            .sort()
            .join("|") !== "clientId|disabled" ||
          (result as Record<string, unknown>).clientId !== client.id ||
          (result as Record<string, unknown>).disabled !== true
        ) {
          throw new Error(
            t("disableUnusedDownloadClient.theServerReturnedAnInvalid2")
          );
        }
        if (!isCurrent(token)) return;
        setCompleted(true);
        setPreview(null);
        await queryClient.invalidateQueries({ queryKey: ["download-clients"] });
      } catch (cause) {
        if (!isCurrent(token)) return;
        const conflict = cause instanceof ApiRequestError && cause.status === 409;
        const message =
          cause instanceof Error
            ? cause.message === t("settingsPanels.invalidAck")
              ? t("disableUnusedDownloadClient.theServerReturnedAnInvalid2")
              : cause.message
            : t("disableUnusedDownloadClient.theRequestDidNotComplete");
        setStale(true);
        setError(
          conflict
            ? t("residual.the_reviewed_state_changed_refresh_the_review_and_ch_9421e8")
            : message
        );
        if (message.startsWith(t("residual.the_client_changed_b98287"))) {
          void queryClient.invalidateQueries({ queryKey: ["download-clients"] });
        }
      } finally {
        submitting.current = false;
        activeWrites.delete(client.id);
        notifyWriteState(client.id);
        if (mounted.current) setWriting(false);
      }
    })();
  };

  if (completed) {
    return (
      <p
        role="status"
        className="mb-4 rounded-panel border border-success/30 bg-success/5 p-3 text-ui text-ink-2"
      >{t("disableUnusedDownloadClient.clientDisabledItsStoredRecord")}</p>
    );
  }

  return (
    <div className="mb-4 min-w-0 max-w-full">
      <Button variant="secondary" onClick={openReview} disabled={sharedWrite}>
        {sharedWrite ? t("disableUnusedDownloadClient.disableRequestInProgress") : t("disableUnusedDownloadClient.reviewUnusedClient")}
      </Button>
      {open ? (
        <section
          aria-labelledby={`retirement-title-${client.id}`}
          className="mt-3 min-w-0 rounded-panel border border-rule bg-canvas p-3 sm:p-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h4 id={`retirement-title-${client.id}`} className="font-medium text-ink">{t("disableUnusedDownloadClient.reviewDisabling", { name: client.name })}
            </h4>
            <Button variant="ghost" onClick={closeReview} disabled={writing || sharedWrite || write.pending || write.uncertain} aria-label={t("disableUnusedDownloadClient.closeUnusedClientReview")}>{t("disableUnusedDownloadClient.close")}</Button>
          </div>
          <p className="mt-2 max-w-[72ch] text-ui leading-5 text-ink-2">{t("disableUnusedDownloadClient.disablingThisRegistrationOnlyPrevents")}</p>
          {loading ? (
            <p role="status" className="mt-3 text-ui text-ink-3">{t("disableUnusedDownloadClient.checkingCurrentEligibility")}</p>
          ) : null}
          {preview ? (
            <div className="mt-3 space-y-2 text-ui">
              <p>
                <span className="font-medium">{t("disableUnusedDownloadClient.client")}</span> {preview.name} ({preview.kind})
              </p>
              {preview.canDisable ? (
                <p role="status" className="text-success">{t("disableUnusedDownloadClient.noActiveMediarrDownloadsOr")}</p>
              ) : (
                <p role="status" className="text-warning">{t("disableUnusedDownloadClient.cannotDisable", { displayBlockReason: displayBlockReason(preview.blockReason ?? t("comicsPage.unknown")) })}
                </p>
              )}
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="mt-3 text-ui text-danger">
              {error}
            </p>
          ) : null}
          {sharedWrite ? (
            <p role="status" className="mt-3 text-ui text-ink-3">{t("disableUnusedDownloadClient.theDisableRequestIsStill")}</p>
          ) : null}
          {preview?.canDisable && client.kind === "deluge" && !stale
            ? <PrepareDedicatedDeluge clientId={client.id} revision={preview.revision} />
            : null}
          <div className="mt-4 flex flex-wrap gap-2">
            {preview?.canDisable ? (
              <Button
                variant="danger"
                onClick={confirmDisable}
                disabled={loading || writing || sharedWrite || stale || write.pending || write.uncertain}
              >
                {writing || sharedWrite ? t("disableUnusedDownloadClient.disabling") : t("disableUnusedDownloadClient.confirmDisableUnusedClient")}
              </Button>
            ) : null}
            {stale || (!preview && !loading && error) ? (
              <Button
                variant="secondary"
                onClick={refreshReview}
                disabled={loading || writing || sharedWrite || write.pending || !write.readReady}
              >{t("disableUnusedDownloadClient.refreshReview")}</Button>
            ) : null}
            <Button variant="ghost" onClick={closeReview} disabled={writing || sharedWrite || write.pending || write.uncertain}>{t("disableUnusedDownloadClient.closeReview")}</Button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
