import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { DirtyFormActions } from "./DirtyFormActions.js";

interface Settings {
  endpoint: string | null;
  model: string;
}

/**
 * Optional speech-to-text service (TODO 297): off until the owner names a Whisper-compatible
 * server. Episode audio is sent only there, and only when someone asks for a transcript.
 */
export function TranscriptionSettings({ disabled }: { disabled: boolean }) {
  const session = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [model, setModel] = useState("whisper-1");
  const admin = session.data?.user.role === "admin";
  const settings = useQuery({
    queryKey: ["transcription", "settings"],
    queryFn: () => api<Settings>("/transcription/settings"),
    enabled: open && admin,
  });
  useEffect(() => {
    if (!settings.data) return;
    setEndpoint(settings.data.endpoint ?? "");
    setModel(settings.data.model);
  }, [settings.data]);
  const save = useMutation({
    mutationFn: () =>
      api<Settings>("/transcription/settings", {
        method: "PUT",
        body: JSON.stringify({
          endpoint: endpoint.trim() || null,
          model: model.trim() || "whisper-1",
        }),
      }),
    onSuccess: (value) => qc.setQueryData(["transcription", "settings"], value),
  });
  if (!admin) return null;
  return (
    <details
      className="mt-4 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("transcriptionSettings.speechToTextTranscripts")}</summary>
      <form
        className="mt-2 grid gap-2 text-ui"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <p className="text-ink-3">{t("transcriptionSettings.aWhisperCompatibleServerOpenai")}</p>
        {settings.isPending && open && <p role="status">{t("transcriptionSettings.loading")}</p>}
        {settings.error && <p role="alert">{t("transcriptionSettings.couldNotLoad", { message: settings.error.message })}</p>}
        <label className="grid gap-1">
          <span>{t("transcriptionSettings.serviceUrl")}</span>
          <input
            type="url"
            value={endpoint}
            onChange={(event) => setEndpoint(event.target.value)}
            placeholder="http://whisper:8000"
            className="min-w-0 rounded-control border border-rule bg-raised px-2 py-1"
            disabled={disabled}
          />
        </label>
        <label className="grid gap-1">
          <span>{t("transcriptionSettings.model")}</span>
          <input
            value={model}
            onChange={(event) => setModel(event.target.value)}
            className="min-w-0 rounded-control border border-rule bg-raised px-2 py-1"
            disabled={disabled}
          />
        </label>
        <DirtyFormActions dirty={!!settings.data && (endpoint !== (settings.data.endpoint ?? "") || model !== settings.data.model)} revision={JSON.stringify([endpoint, model])} busy={save.isPending} label={t("transcriptionSettings.speechToTextTranscripts")} onCancel={() => { if (settings.data) { setEndpoint(settings.data.endpoint ?? ""); setModel(settings.data.model); } }} className="flex flex-wrap gap-2">
          <Button
            type="submit"
            className="rounded-control border border-rule px-3 py-1"
            disabled={disabled || save.isPending}
          >
            {save.isPending ? t("transcriptionSettings.saving") : t("transcriptionSettings.save")}
          </Button>
        </DirtyFormActions>
        {save.error && <p role="alert">{t("transcriptionSettings.couldNotSave", { message: save.error.message })}</p>}
        {save.isSuccess && <p role="status">{t("transcriptionSettings.saved")}</p>}
      </form>
    </details>
  );
}
