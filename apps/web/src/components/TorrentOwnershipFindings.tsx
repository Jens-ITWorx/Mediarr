import { useState } from "react";
import { TorrentRetirementReview } from "./TorrentRetirementReview.js";
import { useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { t } from "../i18n/messages.js";

interface TorrentFindings {
  brokenHardlinks: {
    libraryFile: string;
    torrentFile: string;
    sizeBytes: number;
    wasteBytes: number;
  }[];
  wasteBytes: number;
  unregisteredTorrents: {
    torrentId: string;
    name: string;
    client: string | null;
    trackerMessage: string | null;
  }[];
  missingDataTorrents: { torrentId: string; name: string; client: string | null }[];
}

/**
 * Torrent ownership findings (TODO 127/128): copies that should be hardlinks, torrents the tracker
 * no longer knows, and torrents whose data is gone. Review only; loads when opened.
 */
export function TorrentOwnershipFindings() {
  const session = useSession();
  const [open, setOpen] = useState(false);
  const admin = session.data?.user.role === "admin";
  const query = useQuery({
    queryKey: ["ownership", "torrent-findings"],
    queryFn: () => api<TorrentFindings>("/ownership/torrent-findings"),
    enabled: open && admin,
  });
  if (!admin) return null;
  const data = query.data;
  return (
    <details
      className="mt-4 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("torrentOwnershipFindings.torrentOwnershipFindings")}</summary>
      <div className="mt-2 grid gap-3">
        <p className="text-meta text-ink-3">{t("torrentOwnershipFindings.fromTheTorrentClientsMediarr")}</p>
        {query.isPending && open && <p role="status">{t("torrentOwnershipFindings.loading")}</p>}
        {query.error && <p role="alert">{t("torrentOwnershipFindings.couldNotLoadFindings", { message: query.error.message })}</p>}
        {data && (
          <>
            <section aria-label={t("torrentOwnershipFindings.copiesThatShouldBeHardlinks")}>
              <h4 className="text-meta font-semibold">{t("torrentOwnershipFindings.copiesInsteadOfHardlinks", { length: data.brokenHardlinks.length, value: data.wasteBytes > 0 ? t("residual.value0_duplicated_f14203", { value0: formatBytes(data.wasteBytes) }) : "" })}</h4>
              <ul className="mt-1 grid gap-0.5 text-meta">
                {data.brokenHardlinks.slice(0, 50).map((entry, index) => (
                  <li key={index} className="break-all">
                    {entry.libraryFile} ↔ {entry.torrentFile} · {formatBytes(entry.sizeBytes)}
                  </li>
                ))}
              </ul>
            </section>
            <section aria-label={t("torrentOwnershipFindings.unregisteredTorrents")}>
              <h4 className="text-meta font-semibold">{t("torrentOwnershipFindings.unregisteredOnTheTracker", { length: data.unregisteredTorrents.length })}</h4>
              <ul className="mt-1 grid gap-0.5 text-meta">
                {data.unregisteredTorrents.map((torrent) => (
                  <li key={torrent.torrentId} className="break-words">
                    {torrent.name}
                    <span className="text-ink-3">
                      {torrent.client ? ` · ${torrent.client}` : ""}
                      {torrent.trackerMessage ? ` · “${torrent.trackerMessage}”` : ""}
                    </span>
                    <TorrentRetirementReview torrentId={torrent.torrentId} />
                  </li>
                ))}
              </ul>
            </section>
            <section aria-label={t("torrentOwnershipFindings.torrentsWithMissingData")}>
              <h4 className="text-meta font-semibold">{t("torrentOwnershipFindings.dataMissingOnDisk", { length: data.missingDataTorrents.length })}</h4>
              <ul className="mt-1 grid gap-0.5 text-meta">
                {data.missingDataTorrents.map((torrent) => (
                  <li key={torrent.torrentId} className="break-words">
                    {torrent.name}
                    {torrent.client && <span className="text-ink-3"> · {torrent.client}</span>}
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
      </div>
    </details>
  );
}
