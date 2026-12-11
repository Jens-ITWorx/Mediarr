import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { withReadableQueryData } from "../lib/cached-read.js";
import { Button, Panel, QueryErrorState, Toggle } from "./ui/index.js";

interface TraktStatus {
  clientConfigured: boolean;
  secretConfigured: boolean;
  linked: boolean;
  relinkRequired?: boolean;
  reportCollection: boolean;
  lastSyncAt: string | null;
  watchedCount: number;
}

interface TraktLink {
  linkId: string;
  userCode: string;
  verificationUrl: string;
  intervalSeconds: number;
  expiresAt: string;
}

/**
 * FE092 + FE094: link your own Trakt account with a code, read its watch history as watched state,
 * and optionally report your collection to Trakt. The account token stays on the server.
 */
export function TraktPanel({ disabled, disabledReason }: { disabled: boolean; disabledReason: string }) {
  const qc = useQueryClient();
  const status = withReadableQueryData(useQuery({ queryKey: ["trakt-status"], queryFn: () => api<TraktStatus>("/integrations/trakt") }));
  const actionsDisabled = disabled || !status.isSuccess || status.isFetching;
  const [link, setLink] = useState<TraktLink | null>(null);
  const [result, setResult] = useState<"linked" | "expired" | "denied" | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["trakt-status"] });
  const start = useMutation({
    mutationFn: () => api<TraktLink>("/integrations/trakt/link", { method: "POST" }),
    onSuccess: (value) => {
      setLink(value);
      setResult(null);
    },
  });
  const check = useMutation({
    mutationFn: (linkId: string) =>
      api<{ state: "linked" | "pending" | "expired" | "denied" }>(`/integrations/trakt/link/${linkId}/check`, { method: "POST" }),
    onSuccess: ({ state }) => {
      if (state === "pending") return;
      setLink(null);
      setResult(state);
      refresh();
    },
    onError: () => setLink(null),
  });
  const unlink = useMutation({ mutationFn: () => api("/integrations/trakt/link", { method: "DELETE" }), onSuccess: refresh });
  const report = useMutation({
    mutationFn: (reportCollection: boolean) =>
      api("/integrations/trakt/settings", { method: "PUT", body: JSON.stringify({ reportCollection }) }),
    onSuccess: refresh,
  });
  useEffect(() => {
    if (!link || actionsDisabled) return undefined;
    const timer = window.setInterval(() => {
      if (Date.parse(link.expiresAt) <= Date.now()) {
        setLink(null);
        setResult("expired");
      } else if (!check.isPending) check.mutate(link.linkId);
    }, Math.max(5, link.intervalSeconds) * 1000);
    return () => window.clearInterval(timer);
  }, [link, check, actionsDisabled]);
  const data = status.data;
  return (
    <Panel title={t("fe092.title")} description={t("fe092.description")}>
      {status.isPending && <p role="status" className="text-meta text-ink-3">{t("fe092.statusLoading")}</p>}
      {status.isError && <QueryErrorState error={status.error} onRetry={() => void status.refetch()} />}
      {!data ? null : !data.clientConfigured || !data.secretConfigured ? (
        <p className="text-meta text-ink-3">{t("fe092.needsKeys")}</p>
      ) : (
        <div className="space-y-2 text-meta">
          {data.relinkRequired && <p role="alert" className="text-warning">{t("fe092.relinkRequired")}</p>}
          {data.linked ? (
            <>
              <p className="text-ink-2">
                {data.lastSyncAt
                  ? t("fe092.linkedSynced", { count: data.watchedCount, at: formatDateTime(data.lastSyncAt) })
                  : t("fe092.linked")}
              </p>
              <Toggle
                id="trakt-report-collection"
                label={t("fe094.toggle")}
                checked={data.reportCollection}
                onChange={(value) => report.mutate(value)}
                disabled={actionsDisabled || report.isPending}
              />
              <p className="text-ink-3">{t("fe094.hint")}</p>
              <Button variant="ghost" onClick={() => unlink.mutate()} disabled={actionsDisabled || unlink.isPending}>
                {t("fe092.unlink")}
              </Button>
            </>
          ) : link ? (
            <p role="status" className="text-ink-2">
              {t("fe092.enterCode")}{" "}
              <a className="underline" href={link.verificationUrl} target="_blank" rel="noopener noreferrer">
                {link.verificationUrl.replace(/^https:\/\//, "")}
              </a>
              : <span className="text-ui font-semibold tabular-nums text-ink">{link.userCode}</span>
            </p>
          ) : (
            <Button onClick={() => start.mutate()} disabled={actionsDisabled || start.isPending}>
              {t("fe092.link")}
            </Button>
          )}
          {disabled && disabledReason && <p className="text-meta text-ink-3">{disabledReason}</p>}
          {result === "linked" && <p role="status" className="text-success">{t("fe092.done")}</p>}
          {(result === "expired" || result === "denied") && <p role="alert" className="text-warning">{t("fe092.notLinked")}</p>}
          {(start.isError || check.isError || report.isError || unlink.isError) && (
            <p role="alert" className="text-danger">{t("fe092.failed")}</p>
          )}
        </div>
      )}
    </Panel>
  );
}
