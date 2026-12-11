import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

/**
 * Speech-to-text subtitle for one media file (TODO 187). Runs as a job on the owner's configured
 * Whisper-compatible service; the result is placed as a "transcribed" sidecar with lineage.
 */
export function TranscribeSubtitle({
  mediaFileAssetId,
  disabled,
}: {
  mediaFileAssetId: string;
  disabled: boolean;
}) {
  const [language, setLanguage] = useState("en");
  const request = useMutation({
    mutationFn: () =>
      api<{ jobId: string }>("/subtitles/transcribe", {
        method: "POST",
        body: JSON.stringify({ mediaFileAssetId, language }),
      }),
  });
  return (
    <div className="flex flex-wrap items-end gap-2 text-xs">
      <label className="grid gap-1">
        <span>{t("transcribeSubtitle.spokenLanguage")}</span>
        <input
          value={language}
          onChange={(event) => setLanguage(event.target.value.trim().toLowerCase())}
          pattern="[a-z]{2,3}"
          maxLength={3}
          className="w-20 rounded-control border border-rule bg-raised px-2 py-1"
          disabled={disabled}
        />
      </label>
      <Button
        disabled={disabled || request.isPending || !/^[a-z]{2,3}$/.test(language)}
        onClick={() => request.mutate()}
      >
        {request.isPending ? t("transcribeSubtitle.queueing") : t("transcribeSubtitle.generateSubtitlesFromSpeech")}
      </Button>
      {request.isSuccess && (
        <p role="status">{t("transcribeSubtitle.queuedTheSubtitleAppearsWhen")}</p>
      )}
      {request.error && <p role="alert">{request.error.message}</p>}
    </div>
  );
}
