import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { parseDuplicateGrabs, shouldCheckDuplicates } from "../lib/duplicate-grabs.js";
import { formatRecent } from "../lib/format.js";
import { statusLabel } from "../lib/status-catalog.js";

/** OP036: a quiet warning when the same item and slot is downloading more than once. */
export function DuplicateGrabsNotice({ activeCount, scope }: { activeCount: number; scope: readonly unknown[] }) {
  const duplicates = useQuery({
    queryKey: ["downloads", "duplicate-grabs", ...scope],
    enabled: shouldCheckDuplicates(activeCount),
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => parseDuplicateGrabs(await api<unknown>("/downloads/duplicate-grabs", { signal })),
  });
  if (!shouldCheckDuplicates(activeCount) || !duplicates.data || duplicates.data.groups.length === 0) return null;
  const now = Date.now();
  return (
    <section
      aria-label={t("duplicateGrabs.title")}
      className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink"
    >
      <p className="font-medium">{t("duplicateGrabs.summary", { count: duplicates.data.groups.length })}</p>
      <ul className="mt-1 grid gap-2">
        {duplicates.data.groups.map((group) => (
          <li key={`${group.resourceRef}|${group.slotKey ?? ""}`}>
            <ul className="grid gap-0.5 text-meta text-ink-2">
              {group.grabs.map((grab) => (
                <li key={grab.id} className="[overflow-wrap:anywhere]">
                  <span className="text-ink">{grab.releaseTitle}</span> · {statusLabel(grab.status)} ·{" "}
                  {formatRecent(grab.grabbedAt, now)}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-meta text-ink-2">{t("duplicateGrabs.hint")}</p>
    </section>
  );
}
