import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { readSyncCheck, syncCheckMessage, usableOffset } from "../lib/subtitle-sync-check.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * FE111 in the subtitle workbench: compare the selected external subtitle with the speech-to-text
 * subtitle of the same file and language, and offer the fixed offset for the timing field. The
 * existing preview and guarded sync steps stay the only way to change the file.
 */
export function SubtitleSyncCheck({
  artifactId,
  disabled,
  onUseOffset,
}: {
  artifactId: string;
  disabled: boolean;
  onUseOffset: (offsetMs: number) => void;
}) {
  const check = useQuery({
    queryKey: ["subtitle-sync-check", artifactId],
    queryFn: async ({ signal }) =>
      readSyncCheck(await api<unknown>(`/subtitles/sync/check?artifactId=${encodeURIComponent(artifactId)}`, { signal })),
    enabled: false,
    retry: false,
  });
  const offset = usableOffset(check.data);
  return (
    <div className="flex flex-wrap items-center gap-2 text-meta">
      <Button onClick={() => void check.refetch()} disabled={disabled || check.isFetching}>
        {check.isFetching ? t("subtitleSyncCheck.checking") : t("subtitleSyncCheck.check")}
      </Button>
      {check.data && (
        <span role="status" className={check.data.state === "checked" && check.data.verdict === "offset" ? "text-warning" : "text-ink-2"}>
          {syncCheckMessage(check.data)}
        </span>
      )}
      {offset !== null && (
        <Button onClick={() => onUseOffset(offset)} disabled={disabled}>
          {t("subtitleSyncCheck.useOffset", { offset })}
        </Button>
      )}
      {check.isError && (
        <span role="alert" className="text-danger">
          {check.error instanceof Error ? check.error.message : t("subtitleSyncCheck.failed")}
        </span>
      )}
    </div>
  );
}
