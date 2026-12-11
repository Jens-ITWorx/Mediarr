import { useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import { api, isApiNotFoundError } from "../lib/api.js";
import { musicAddRequestPath, parseVerifiedMusicAdd } from "../lib/music-verified-add.js";
import { UiIcon } from "./UiIcon.js";
import { Button, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();
const labels = {
  get queued() { return t("verifiedMusicAddProgress.queued"); },
  get verifying() { return t("verifiedMusicAddProgress.verifyingDates"); },
  get failed() { return t("verifiedMusicAddProgress.verificationFailed"); },
  get cancelled() { return t("verifiedMusicAddProgress.cancelled"); },
  get applied() { return t("verifiedMusicAddProgress.added"); },
};

export function VerifiedMusicAddProgress({
  actorId,
  ids,
  canChange,
  onDone,
  onDismiss,
  onForgetMissing,
}: {
  actorId: string;
  ids: string[];
  canChange: boolean;
  onDone: () => void;
  onDismiss: () => void;
  onForgetMissing: (ids: string[]) => void;
}) {
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const progress = useQuery({
    queryKey: ["music-add-progress", actorId, ids],
    queryFn: ({ signal }) =>
      Promise.all(
        ids.map(async (id) => {
          try {
            return {
              id,
              request: parseVerifiedMusicAdd(
                await api<unknown>(musicAddRequestPath(id), { signal }),
                id
              ),
            };
          } catch (error) {
            if (isApiNotFoundError(error)) return { id, request: null };
            throw error;
          }
        })
      ),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: (query) =>
      query.state.status === "error"
        ? false
        : !query.state.data ||
            query.state.data.some(
              ({ request }) => request?.status === "queued" || request?.status === "verifying"
            )
          ? 1500
          : false,
  });
  const command = useMutation({
    mutationFn: async ({ id, action }: { id: string; action: "cancel" | "resume" }) => {
      if (!canChange || !online) throw new Error(t("verifiedMusicAddProgress.musicAddActionIsUnavailable"));
      return parseVerifiedMusicAdd(
        await api<unknown>(musicAddRequestPath(id, action), { method: "POST" }),
        id
      );
    },
    onSuccess: () => {
      void progress.refetch();
    },
  });
  const current = online && progress.isSuccess ? progress.data : null;
  const missing = current?.filter(({ request }) => request === null).map(({ id }) => id) ?? [];
  const requests = current?.flatMap(({ request }) => (request ? [request] : [])) ?? [];
  const done = Boolean(
    current?.length &&
    missing.length === 0 &&
    requests.every((request) => request.status === "applied")
  );
  const terminal = Boolean(
    current?.length &&
    missing.length === 0 &&
    requests.every((request) => request.status !== "queued" && request.status !== "verifying")
  );
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex items-center justify-between gap-3 border-b border-rule pb-2">
        <h3 className="text-body font-semibold">{t("verifiedMusicAddProgress.musicAddRequests")}</h3>
        <Button
          variant="ghost"
          className="flex w-11 shrink-0 justify-center px-0"
          title={t("verifiedMusicAddProgress.refreshMusicAdd")}
          aria-label={t("verifiedMusicAddProgress.refreshMusicAdd")}
          disabled={progress.isFetching || command.isPending}
          onClick={() => void progress.refetch()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>
      <div role="status" aria-live="polite">
        {!online ? (
          <p className="text-meta text-ink-2">{t("verifiedMusicAddProgress.progressUnknownNetworkConnectionUnavaila")}</p>
        ) : progress.isError ? (
          <p className="text-meta text-danger">{t("verifiedMusicAddProgress.musicAddProgressCouldNot")}</p>
        ) : progress.isPending ? (
          <p className="text-meta text-ink-2">{t("verifiedMusicAddProgress.loadingMusicAddProgress")}</p>
        ) : done ? (
          <p className="text-meta text-success">{t("verifiedMusicAddProgress.musicAddRequestsCompleted")}</p>
        ) : terminal || missing.length > 0 ? (
          <p className="text-meta text-ink-2">{t("verifiedMusicAddProgress.musicAddRequestsRequireAttention")}</p>
        ) : (
          <p className="text-meta text-ink-2">{t("verifiedMusicAddProgress.verifyingReleaseDatesBeforeAdding")}</p>
        )}
      </div>
      {current && (
        <ul className="divide-y divide-rule border-y border-rule">
          {requests.map((request) => (
            <li
              key={request.requestId}
              className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0">
                <p className="mb-1 break-words text-meta font-medium [overflow-wrap:anywhere]">
                  {request.artistName}
                </p>
                <StateChip
                  tone={
                    request.status === "failed"
                      ? "warning"
                      : request.status === "applied"
                        ? "success"
                        : "neutral"
                  }
                >
                  {labels[request.status]}
                </StateChip>
                <p className="mt-1 text-meta text-ink-2">
                  {t("verifiedMusicAddProgress.verified", { verified: request.verified, total: request.total })}</p>
                {request.error && (
                  <p className="mt-1 break-words text-meta text-danger">{request.error}</p>
                )}
              </div>
              {request.status !== "applied" && (
                <Button
                  variant="secondary"
                  disabled={!canChange || command.isPending || !online || progress.isFetching}
                  onClick={() =>
                    command.mutate({
                      id: request.requestId,
                      action:
                        request.status === "failed" || request.status === "cancelled"
                          ? "resume"
                          : "cancel",
                    })
                  }
                >
                  <UiIcon
                    name={
                      request.status === "failed" || request.status === "cancelled"
                        ? "refresh"
                        : "close"
                    }
                  />
                  {request.status === "failed" || request.status === "cancelled"
                    ? t("verifiedMusicAddProgress.resume")
                    : t("verifiedMusicAddProgress.cancelRequest")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && (
        <div className="grid gap-2 border-y border-rule py-3">
          <p className="text-meta text-ink-2">
            {t("verifiedMusicAddProgress.musicAddRequestSNo", { length: missing.length })}</p>
          <Button
            variant="secondary"
            disabled={!online || progress.isFetching || command.isPending}
            onClick={() => onForgetMissing(missing)}
          >
            <UiIcon name="close" />{t("verifiedMusicAddProgress.removeMissingReferences")}</Button>
        </div>
      )}
      {command.isError && (
        <p role="alert" className="text-meta text-danger">{t("verifiedMusicAddProgress.musicAddActionFailedRefresh")}</p>
      )}
      <div className="flex justify-end gap-2 border-t border-rule pt-3">
        {terminal && !done && (
          <Button variant="ghost" onClick={onDismiss}>{t("verifiedMusicAddProgress.backToSelection")}</Button>
        )}
        {done && (
          <Button variant="primary" onClick={onDone}>{t("verifiedMusicAddProgress.done")}</Button>
        )}
      </div>
    </div>
  );
}
