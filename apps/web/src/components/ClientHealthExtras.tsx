import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDate } from "../lib/format.js";
import {
  accountExpiryView,
  canRetryBlockedImports,
  usedShare,
  type DownloadFolderSpace,
  type PathBlockedSummary,
} from "../lib/client-health-extras.js";
import { Button, ReelMeter, StateChip } from "./ui/index.js";

/**
 * Extra health facts on a download-client row: free space per download folder (OP054), a paid
 * account that is about to end (FE072, only when the client reports it) and imports that stopped
 * on a path problem and can be retried now (FE078). Everything comes with the client list.
 */
export function ClientHealthExtras({
  clientId,
  clientName,
  accountExpiresAt,
  downloadSpace,
  pathBlocked,
  effectsDisabled,
}: {
  clientId: string;
  clientName: string;
  accountExpiresAt?: string | null | undefined;
  downloadSpace?: DownloadFolderSpace[] | undefined;
  pathBlocked?: PathBlockedSummary | undefined;
  effectsDisabled: boolean;
}) {
  const qc = useQueryClient();
  const retry = useMutation({
    mutationFn: () =>
      api<{ queued: string[]; stillBlocked: number }>(
        `/download-clients/${encodeURIComponent(clientId)}/retry-imports`,
        { method: "POST" }
      ),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["download-clients"] }),
  });
  const expiry = accountExpiryView(accountExpiresAt, new Date());
  return (
    <div className="mt-2 grid gap-1 text-meta">
      {downloadSpace !== undefined && <p className="text-ink-3">{t("clientStorage.hostView")}</p>}
      {downloadSpace?.map((space) => {
        const share = usedShare(space);
        return (
          <div key={space.path} className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 break-all text-ink-2">{space.path}</span>
            {share === null ? (
              <StateChip tone="neutral">{t("uxHealth.clientSpace.unknown")}</StateChip>
            ) : (
              <>
                <ReelMeter
                  value={share}
                  tone={space.state === "low" ? "warning" : "accent"}
                  label={t("uxHealth.clientSpace.meter", { clientName })}
                />
                <span className={space.state === "low" ? "text-warning" : "text-ink-3"}>
                  {t("uxHealth.clientSpace.free", { free: formatBytes(space.freeBytes ?? 0), total: formatBytes(space.totalBytes ?? 0) })}
                </span>
                {space.state === "low" && <StateChip tone="warning">{t("uxHealth.clientSpace.almostFull")}</StateChip>}
              </>
            )}
          </div>
        );
      })}
      {downloadSpace && downloadSpace.length === 0 && (
        <p className="text-ink-3">{t("uxHealth.clientSpace.noLocalView")}</p>
      )}
      {expiry.state === "soon" && (
        <p className="text-warning">{t("uxHealth.account.soon", { days: expiry.daysLeft, date: formatDate(expiry.expiresAt) })}</p>
      )}
      {expiry.state === "expired" && (
        <p className="text-danger">{t("uxHealth.account.expired", { date: formatDate(expiry.expiresAt) })}</p>
      )}
      {expiry.state === "ok" && (
        <p className="text-ink-3">{t("uxHealth.account.ok", { date: formatDate(expiry.expiresAt) })}</p>
      )}
      {pathBlocked && pathBlocked.total > 0 && (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <span className="text-warning">
            {t("uxHealth.blockedImports.summary", { total: pathBlocked.total, reachable: pathBlocked.reachable })}
          </span>
          {canRetryBlockedImports(pathBlocked) && (
            <Button
              variant="secondary"
              disabled={effectsDisabled || retry.isPending}
              aria-label={t("uxHealth.blockedImports.retryFor", { clientName })}
              onClick={() => retry.mutate()}
            >
              {retry.isPending ? t("uxHealth.blockedImports.retrying") : t("uxHealth.blockedImports.retry", { count: pathBlocked.reachable })}
            </Button>
          )}
        </div>
      )}
      {retry.isSuccess && (
        <p role="status" className="text-success">{t("uxHealth.blockedImports.queued", { count: retry.data.queued.length })}</p>
      )}
      {retry.isError && <p role="alert" className="text-danger">{retry.error.message}</p>}
    </div>
  );
}
