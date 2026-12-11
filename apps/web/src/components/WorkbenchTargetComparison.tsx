import { UiIcon } from "./UiIcon.js";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

interface Evidence {
  state: "present" | "absent" | "unknown";
  disposition: "conflict" | "available" | "unknown" | "registration";
  currentFilesComplete: boolean;
  target: { path: string; sizeBytes: number | null };
  currentFiles: {
    id: string;
    path: string;
    sizeBytes: number;
    importQuality: string | null;
    mediaInfo: Record<string, unknown> | null;
  }[];
}
function facts(media: Record<string, unknown> | null): string {
  if (!media) return "—";
  const video =
    media.video && typeof media.video === "object"
      ? (media.video as Record<string, unknown>)
      : null;
  const audio = Array.isArray(media.audio) ? media.audio : [];
  const strings = [
    typeof media.container === "string" ? media.container : null,
    typeof video?.codec === "string" ? video.codec : null,
    typeof video?.height === "number" ? `${video.height}p` : null,
    ...audio.flatMap((row) =>
      row && typeof row === "object" && "codec" in row && typeof row.codec === "string"
        ? [row.codec]
        : []
    ),
  ];
  return [...new Set(strings.filter(Boolean))].join(" · ") || "—";
}
export function WorkbenchTargetComparison({
  sourcePath,
  sizeBytes,
  media,
  targetPath,
  representationTarget,
  strategy,
}: {
  sourcePath: string;
  sizeBytes: number;
  media: Record<string, unknown> | null;
  targetPath: string | null;
  representationTarget: string | null;
  strategy?: string | undefined;
}) {
  const qc = useQueryClient(),
    session = useSession(),
    scope = mixedReadScope(session.data),
    role = session.data?.user.role;
  const fresh = () =>
    Boolean(
      scope &&
      session.isSuccess &&
      role === "admin" &&
      isCurrentMixedReadScope(qc, scope) &&
      qc.getQueryData<typeof session.data>(["session"])?.user.role === role
    );
  const query = useQuery({
    queryKey: [
      "workbench-target-evidence",
      ...(scope ?? []),
      role,
      targetPath,
      representationTarget,
      strategy,
    ],
    enabled: fresh() && !!targetPath,
    queryFn: async ({ signal }) => {
      if (!fresh()) throw new Error(t("videoLibrary.scopeChanged"));
      const params = new URLSearchParams({ targetPath: targetPath! });
      if(strategy === "register")params.set("inPlace","1");
      if (representationTarget) params.set("representationTarget", representationTarget);
      const result = await api<Evidence>(`/workbench/target-evidence?${params}`, { signal });
      if (!fresh()) throw new Error(t("videoLibrary.scopeChanged"));
      return result;
    },
    refetchOnWindowFocus: true,
  });
  const evidence = fresh() && query.isSuccess && !query.isPlaceholderData ? query.data : null;
  if (!fresh()) return null;
  return (
    <section className="@container grid min-w-0 gap-5" aria-label={t("workbenchReview.comparison")}>
      <h3 className="flex min-w-0 items-center gap-3 text-title font-semibold">
        <img
          src="/design/cutout-5-import-comparison.webp"
          alt=""
          width={32}
          height={30}
          className="h-auto w-8 shrink-0"
        />
        {t("workbenchReview.comparison")}
      </h3>
      <div className="grid min-w-0 items-stretch gap-4 @min-[48rem]:grid-cols-2">
        <div className="min-w-0 rounded-panel border border-rule bg-raised p-5 sm:p-8">
          <h4 className="mb-4 flex items-center gap-3 text-label font-medium uppercase text-ink-3">
            <UiIcon name="draft" />
            {t("workbenchReview.source")}
          </h4>
          <p className="mt-3 break-all text-title font-medium">{sourcePath}</p>
          <p className="mt-4 border-t border-rule pt-3 text-body">
            {formatBytes(sizeBytes)} · {facts(media)}
          </p>
        </div>
        <div className="min-w-0 rounded-panel border border-rule bg-raised p-5 sm:p-8">
          <h4 className="mb-4 flex items-center gap-3 text-label font-medium uppercase text-ink-3">
            <UiIcon name="folder" />
            {t("workbenchReview.target")}
          </h4>
          <p className="mt-3 break-all text-title font-medium">{targetPath ?? t("workbenchReview.noTarget")}</p>
          {evidence ? (
            <>
              <StateChip
                tone={
                  evidence.disposition === "conflict"
                    ? "warning"
                    : evidence.disposition === "registration" ? "info" : evidence.disposition === "available"
                      ? "success"
                      : "neutral"
                }
              >
                {t(
                  evidence.disposition === "conflict"
                    ? "workbenchReview.conflict"
                    : evidence.disposition === "registration" ? "workbenchReview.registration" : evidence.disposition === "available"
                      ? "workbenchReview.absent"
                      : "workbenchReview.unknown"
                )}
              </StateChip>
              {evidence.target.sizeBytes !== null ? (
                <p className="mt-4 border-t border-rule pt-3 text-body">
                  {formatBytes(evidence.target.sizeBytes)}
                </p>
              ) : null}
              {evidence.currentFiles.map((file) => (
                <div key={file.id} className="mt-4 border-t border-rule pt-3 text-body">
                  <p className="break-all">{file.path}</p>
                  <p>
                    {formatBytes(file.sizeBytes)} · {facts(file.mediaInfo)}
                  </p>
                  <p>
                    {t("workbenchReview.recordedQuality")}: {file.importQuality ?? "—"}
                  </p>
                </div>
              ))}
              {!evidence.currentFilesComplete ? (
                <p className="mt-2 text-meta text-warning">{t("workbenchReview.incomplete")}</p>
              ) : null}
            </>
          ) : targetPath ? (
            <p role="status" className="mt-4 border-t border-rule pt-3 text-body">
              {query.isFetching
                ? t("workbenchSlotOverride.resolving")
                : t("workbenchReview.unknown")}
            </p>
          ) : null}
          {query.isError ? (
            <Button variant="ghost" onClick={() => query.refetch()}>
              {t("common.retry")}
            </Button>
          ) : null}
        </div>
      </div>
      <p className="flex items-start gap-3 rounded-panel border border-warning/25 bg-warning/5 p-4 text-ui text-ink-2">
        <UiIcon name="info" />
        {t("workbenchReview.noReplacement")}
      </p>
    </section>
  );
}
