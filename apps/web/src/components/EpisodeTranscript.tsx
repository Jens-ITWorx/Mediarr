import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

interface TranscriptAnswer {
  transcript: {
    format: "vtt";
    content: string;
    service: string;
    model: string;
    createdAt: string;
    current: boolean;
  } | null;
}

/** Plain text of a WebVTT transcript (cue timings and settings dropped). */
function vttText(vtt: string): string {
  return vtt
    .split(/\r?\n/)
    .filter((line) => line && !/^WEBVTT/.test(line) && !/-->/.test(line) && !/^\d+$/.test(line))
    .join("\n");
}

/** Optional speech-to-text for one downloaded episode (TODO 297); loads only when opened. */
export function EpisodeTranscript({
  showId,
  episodeId,
  disabled,
}: {
  showId: string;
  episodeId: string;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const base = `/podcasts/${encodeURIComponent(showId)}/episodes/${encodeURIComponent(episodeId)}`;
  const key = ["podcasts", "transcript", episodeId];
  const transcript = useQuery({
    queryKey: key,
    queryFn: () => api<TranscriptAnswer>(`${base}/transcript`),
    enabled: open,
  });
  const request = useMutation({
    mutationFn: () => api<{ queued: boolean }>(`${base}/transcribe`, { method: "POST" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
  });
  const data = transcript.data?.transcript;
  return (
    <>
      <Button variant="ghost" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{t("episodeTranscript.transcript")}</Button>
      <WorkspaceDialog open={open} onClose={() => setOpen(false)} title={t("episodeTranscript.transcript")} width="xl">
        <div className="text-left text-meta">
          {transcript.isPending && <p role="status">{t("episodeTranscript.loading")}</p>}
          {transcript.error && <p role="alert">{t("episodeTranscript.couldNotLoad", { message: transcript.error.message })}</p>}
          {data && (
            <>
              <p className="mt-1 text-meta text-ink-3">
                {t("episodeTranscript.via", { model: data.model, service: data.service, value: data.current ? "" : t("episodeTranscript.madeFromAnEarlierFile") })}
              </p>
              <p className="mt-2 whitespace-pre-wrap break-words">{vttText(data.content)}</p>
            </>
          )}
          {transcript.data && !data && <p className="mt-1 text-ink-3">{t("episodeTranscript.noTranscriptYet")}</p>}
          <div className="mt-2">
            <Button
              variant="secondary"
              disabled={disabled || request.isPending}
              onClick={() => request.mutate()}
            >
              {request.isSuccess ? t("episodeTranscript.queued") : data ? t("episodeTranscript.transcribeAgain") : t("episodeTranscript.transcribe")}
            </Button>
          </div>
          {request.error && <p role="alert">{request.error.message}</p>}
        </div>
      </WorkspaceDialog>
    </>
  );
}
