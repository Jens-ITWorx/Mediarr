import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { readThroughput, throughputLine, throughputPollMs } from "../lib/sidebar-throughput.js";
import { t } from "../i18n/messages.js";

/** SN028: "▼ 42 MB/s · 3 active" at the foot of the sidebar, on every page; gone when idle. */
export function SidebarThroughput({ collapsed, onNavigate }: { collapsed: boolean; onNavigate: () => void }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const throughput = useQuery({
    queryKey: ["downloads", "throughput", ...(scope ?? [null, null])],
    queryFn: async ({ signal }) => readThroughput(await api<unknown>("/downloads/throughput", { signal })),
    enabled: scope !== null && !session.data?.mfaEnrollmentRequired,
    refetchInterval: (query) => throughputPollMs(query.state.data),
    retry: false,
  });
  const line = throughputLine(throughput.isSuccess ? throughput.data : null);
  if (!line || collapsed) return null;
  return (
    <Link
      to="/downloads"
      hash="active"
      onClick={onNavigate}
      aria-label={t("sn028.label", { line })}
      className="flex min-h-11 items-center gap-1.5 rounded-control px-1 text-meta text-ink-2 hover:text-ink md:min-h-6"
    >
      <span aria-hidden="true" className="text-accent">▼</span>
      <span className="truncate tabular-nums">{line}</span>
    </Link>
  );
}
