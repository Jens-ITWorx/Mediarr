import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, QueryErrorState, SectionLabel, StateChip } from "./ui/index.js";

interface Evidence {
  status: "present" | "unknown";
  reason: "exact" | "no-assets" | "budget" | "mapping" | "ambiguous" | "incomplete" | "not-matched" | "unavailable" | "changed";
  checkedAt: string;
  matchedFiles: number;
  totalFiles: number | null;
  href: string | null;
}
type Kind = "movie" | "series";
interface Server { id: string; name: string; kind: string; enabled: boolean }

export function MediaServerTitleEvidence({ kind, id }: { kind: Kind; id: string }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || !session.isSuccess || session.data?.user.role !== "admin") return null;
  return <ScopedTitleEvidence key={JSON.stringify([kind, id, ...scope])} kind={kind} id={id} scope={scope} />;
}

function ScopedTitleEvidence({ kind, id, scope }: { kind: Kind; id: string; scope: readonly [string, boolean] }) {
  const [open, setOpen] = useState(false), qc = useQueryClient();
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const servers = useQuery({ queryKey: ["title-media-servers", ...scope, "admin"], enabled: open, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("recordedUpgrade.invalid"));
      const value = await api<{ integrations: Server[] }>("/integrations", { signal });
      signal.throwIfAborted();
      if (!current()) throw new Error(t("recordedUpgrade.invalid"));
      return value;
    },
  });
  const choices = servers.isSuccess ? servers.data.integrations.filter(row => row.enabled && ["plex", "jellyfin", "emby"].includes(row.kind)) : [];
  return <details className="mt-6 border-t border-rule pt-4" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer"><SectionLabel>{t("titleServer.title")}</SectionLabel></summary>
    <p className="mt-2 text-meta text-ink-3">{t("titleServer.intro")}</p>
    {servers.isFetching ? <p role="status" className="mt-2 text-meta">{t("mediaServerDrift.reading")}</p>
      : servers.isError ? <QueryErrorState error={servers.error} onRetry={() => void servers.refetch()} code="TITLE-SERVERS" />
        : servers.isSuccess && choices.length === 0 ? <p className="mt-2 text-meta">{t("titleServer.noEnabledServers")}</p> : null}
    {!servers.isFetching && choices.map(server => <TitleEvidenceRead key={JSON.stringify([server.id, kind, id])} server={server} kind={kind} id={id} scope={scope} current={current} />)}
  </details>;
}

function TitleEvidenceRead({ server, kind, id, scope, current }: { server: Server; kind: Kind; id: string; scope: readonly [string, boolean]; current: () => boolean }) {
  const query = useQuery({ queryKey: ["title-server-evidence", server.id, kind, id, ...scope, "admin"], enabled: false, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("recordedUpgrade.invalid"));
      const value = await api<Evidence>(`/integrations/${encodeURIComponent(server.id)}/title-evidence?${new URLSearchParams({ kind, identityId: id })}`, { signal });
      signal.throwIfAborted();
      if (!current()) throw new Error(t("recordedUpgrade.invalid"));
      return value;
    },
  });
  return <section className="mt-3 grid gap-2 border-b border-rule pb-3">
    <div className="flex flex-wrap items-center justify-between gap-3"><h4 className="min-w-0 break-words text-sm font-medium">{server.name}</h4><Button onClick={() => void query.refetch()} disabled={query.isFetching} aria-busy={query.isFetching}>{t(query.isFetching ? "mediaServerDrift.checking" : "titleServer.check")}</Button></div>
    {query.isError ? <QueryErrorState error={query.error} onRetry={() => void query.refetch()} code="TITLE-EVIDENCE" />
      : query.isFetching ? <p role="status" className="text-meta">{t("mediaServerDrift.checking")}</p>
        : query.isSuccess ? <TitleServerEvidenceResult evidence={query.data} serverName={server.name} kind={kind} /> : <p className="text-meta text-ink-3">{t("titleServer.notChecked")}</p>}
  </section>;
}

export function TitleServerEvidenceResult({ evidence, serverName, kind }: { evidence: Evidence; serverName: string; kind: Kind }) {
  const href = evidence.status === "present" && kind === "movie" ? safeTitleServerHref(evidence.href) : null;
  return <div className="grid gap-2">
    <p role="status" className="text-meta"><StateChip tone={evidence.status === "present" ? "success" : "neutral"}>{t(evidence.status === "present" ? "titleServer.present" : "titleServer.unknown")}</StateChip>{" "}{t("titleServer.checked", { time: formatDateTime(evidence.checkedAt) })}</p>
    <p className="text-meta text-ink-3">{t(`titleServer.reason.${evidence.reason}` as MessageKey)}</p>
    {evidence.totalFiles !== null && <p className="text-meta">{t("titleServer.count", { matched: evidence.matchedFiles, total: evidence.totalFiles })}</p>}
    {href && <a className="break-words text-ui text-accent underline" href={href} target="_blank" rel="noopener noreferrer">{t("titleServer.open", { name: serverName })}</a>}
    {evidence.status === "present" && !href && <p className="text-meta text-ink-3">{t("titleServer.noLink")}</p>}
  </div>;
}

/** Defense in depth: accept only the two provider link forms, without URL credentials/secrets. */
export function safeTitleServerHref(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search) return null;
    if (url.origin === "https://app.plex.tv" && url.pathname === "/desktop/" && /^#!\/server\/[A-Za-z0-9-]+\/details\?key=%2Flibrary%2Fmetadata%2F[A-Za-z0-9-]+$/.test(url.hash)) return url.href;
    if (url.pathname.endsWith("/web/index.html") && /^#(?:\/details|!\/item)\?id=[A-Za-z0-9-]+&serverId=[A-Za-z0-9-]+$/.test(url.hash)) return url.href;
    return null;
  } catch { return null; }
}
