import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { t } from "../i18n/messages.js";
import { formatDateTime } from "../lib/format.js";
import {
  describeRemoteStream,
  matchesRemoteStreamReceipt,
  parseRemoteLimit,
  remoteStreamDraft,
  type RemoteStreamResponse,
  type RemoteStreamSettings,
} from "../lib/remote-stream-throttle.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { Button, StateChip, TextInput, Toggle } from "./ui/index.js";

const URL = "/download-clients/remote-stream-throttle";

/**
 * FE010: slow downloads while someone streams from outside the home. Off by default; the state
 * line says what the last check saw and whether the runtime mode withholds the change.
 */
export function RemoteStreamThrottle({ effectsDisabled }: { effectsDisabled: boolean }) {
  const qc = useQueryClient();
  const read = useSettingsClientRead(),
    write = useSettingsWrite("client:remote-stream");
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ enabled: boolean; download: string; upload: string } | null>(null);
  const key = ["remote-stream-throttle", ...(read.scope ?? [null, null]), read.role ?? null];
  const state = useQuery({
    queryKey: key,
    enabled: open && read.allowed,
    queryFn: ({ signal }) => read.read<RemoteStreamResponse>(URL, signal),
    retry: false,
    refetchInterval: open ? 60_000 : false,
  });
  const saved = state.data?.settings;
  const current = draft ?? {
    enabled: saved?.enabled ?? false,
    download: saved?.downloadKiBps == null ? "" : String(saved.downloadKiBps),
    upload: saved?.uploadKiBps == null ? "" : String(saved.uploadKiBps),
  };
  const next = remoteStreamDraft(current.enabled, current.download, current.upload);
  const dirty = draft !== null;
  useSettingsPanelState("client:remote-stream", { dirty });
  const save = useMutation({
    mutationFn: (settings: RemoteStreamSettings) =>
      write.request(
        URL,
        { method: "PUT", body: JSON.stringify(settings) },
        (value): value is { settings: RemoteStreamSettings } => matchesRemoteStreamReceipt(value, settings)
      ),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const busy = save.isPending || write.pending || write.uncertain;
  const status = state.data ? describeRemoteStream(state.data) : null;
  const field = (name: "download" | "upload") => {
    const ok = parseRemoteLimit(current[name]).ok;
    const id = `remote-stream-${name}`;
    return (
      <span className="flex flex-col gap-1">
        <label htmlFor={id} className="text-meta text-ink-3">
          {name === "download" ? t("clientBandwidth.downloadKibS") : t("clientBandwidth.uploadKibS")}
        </label>
        <TextInput
          id={id}
          type="number"
          min={1}
          step={1}
          className="w-32"
          placeholder={t("clientBandwidth.noLimit")}
          value={current[name]}
          aria-invalid={!ok}
          onChange={(event) => setDraft({ ...current, [name]: event.target.value })}
        />
      </span>
    );
  };
  return (
    <details
      className="mt-3 rounded-panel border border-rule bg-raised p-3 text-ui"
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink-2 md:min-h-0">
        {t("remoteStream.title")}
      </summary>
      <p className="mt-2 max-w-3xl text-meta leading-relaxed text-ink-3">{t("remoteStream.explain")}</p>
      {state.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {state.error.message}
        </p>
      )}
      {status && state.data && (
        <section aria-label={t("remoteStream.stateRegion")} className="mt-2 flex flex-wrap items-center gap-2">
          <StateChip tone={status.tone}>{status.text}</StateChip>
          {state.data.state && (
            <span className="text-meta text-ink-3">
              {t("remoteStream.lastCheck", { at: formatDateTime(state.data.state.checkedAt) })}
            </span>
          )}
        </section>
      )}
      {state.data && (
        <fieldset disabled={busy || effectsDisabled} className="mt-3 space-y-3">
          <legend className="sr-only">{t("remoteStream.title")}</legend>
          <Toggle
            id="remote-stream-enabled"
            label={t("remoteStream.enable")}
            checked={current.enabled}
            onChange={(enabled) => setDraft({ ...current, enabled })}
          />
          <div className="flex flex-wrap items-end gap-3">
            {field("download")}
            {field("upload")}
          </div>
          {next === null && (
            <p className="text-meta text-danger">{t("remoteStream.invalid")}</p>
          )}
          {effectsDisabled && <p className="text-meta text-ink-3">{t("ux.observe.mutationsDenied")}</p>}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={!dirty || next === null || busy || !write.readReady}
              onClick={() => next && save.mutate(next)}
            >
              {t("remoteStream.save")}
            </Button>
            {dirty && (
              <Button variant="ghost" onClick={() => setDraft(null)}>
                {t("remoteStream.cancel")}
              </Button>
            )}
          </div>
          {save.isError && (
            <p role="alert" className="text-meta text-danger">
              {save.error.message}
            </p>
          )}
          {save.isSuccess && !dirty && (
            <p role="status" className="text-meta text-ink-2">
              {t("remoteStream.saved")}
            </p>
          )}
        </fieldset>
      )}
    </details>
  );
}
