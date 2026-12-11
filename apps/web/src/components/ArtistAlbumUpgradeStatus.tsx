import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ArtistAlbumUpgradeStatus as UpgradePage } from "@mediarr/contracts";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime, formatRecent } from "../lib/format.js";
import { readArtistAlbumUpgrades } from "../lib/music-album-upgrade-status.js";
import { t } from "../i18n/messages.js";
import { MusicRepresentationReadiness } from "./MusicRepresentationReadiness.js";
import { Button, ExactTime, QueryErrorState, StateChip } from "./ui/index.js";

export function ArtistAlbumUpgradeStatus({ artistId }: { artistId: string }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return null;
  return <ScopedArtistUpgrades key={`${artistId}:${scope[0]}:${scope[1]}:${session.data?.user.role}`} artistId={artistId} scope={scope} />;
}

function ScopedArtistUpgrades({ artistId, scope }: { artistId: string; scope: readonly [string, boolean] }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="mt-5 min-w-0" aria-label={t("artistUpgrades.title")}>
      <Button variant="secondary" aria-expanded={open} aria-controls={`artist-upgrades-${artistId}`} onClick={() => setOpen(value => !value)}>
        {open ? t("artistUpgrades.close") : t("artistUpgrades.check")}
      </Button>
      {open && <div id={`artist-upgrades-${artistId}`} className="mt-3 rounded-panel border border-rule p-3">
        <UpgradeResults artistId={artistId} scope={scope} />
      </div>}
    </section>
  );
}

function lastSearchLabel(lastSearch: UpgradePage["albums"][number]["lastSearch"]): string {
  if (!lastSearch) return t("wanted.lastSearch.never");
  const when = formatRecent(lastSearch.at);
  if (lastSearch.outcome === "failed") return t("wanted.lastSearch.failed", { when });
  if (lastSearch.outcome === "cancelled") return t("artistUpgrades.searchCancelled", { when });
  return lastSearch.results === 0
    ? t("wanted.lastSearch.none", { when })
    : t("wanted.lastSearch.results", { when, count: lastSearch.results });
}

function UpgradeResults({ artistId, scope }: { artistId: string; scope: readonly [string, boolean] }) {
  const [offset, setOffset] = useState(0);
  const status = useQuery({
    queryKey: ["artist-album-upgrades", artistId, offset, ...scope],
    queryFn: async ({ signal }) => readArtistAlbumUpgrades(await api<unknown>(
      `/music/artists/${encodeURIComponent(artistId)}/upgrade-status?offset=${offset}&limit=25`, { signal }
    ), artistId, offset),
    retry: false,
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  return (
    <>
      <h2 className="text-title font-semibold">{t("artistUpgrades.title")}</h2>
      <p className="mt-1 text-meta text-ink-3">{t("artistUpgrades.evidenceHint")}</p>
      {status.isError ? <div className="mt-3"><QueryErrorState error={status.error} onRetry={() => void status.refetch()} code="MUSIC-UPGRADES" /></div>
        : status.isPending ? <p role="status" className="mt-3 text-ui text-ink-3">{t("artistUpgrades.loading")}</p>
        : <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-meta text-ink-3">{t("artistUpgrades.checkedAt", { at: formatDateTime(new Date(status.dataUpdatedAt).toISOString()) })}</p>
            <Button variant="ghost" disabled={status.isFetching} onClick={() => void status.refetch()}>{t("artistUpgrades.refresh")}</Button>
          </div>
          {status.isFetching && <p role="status" className="mt-1 text-meta text-ink-3">{t("artistUpgrades.loading")}</p>}
          {status.data.albums.length === 0 ? <p className="mt-3 text-ui text-ink-3">{t("artistUpgrades.empty")}</p> : (
            <ul className="mt-3 divide-y divide-rule border-y border-rule">
              {status.data.albums.map(album => (
                <li key={album.albumId} className="flex min-w-0 items-start justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <h3 className="break-words text-ui font-medium">{album.title || t("artistUpgrades.untitled")}</h3>
                    {album.upgrades.length > 0 ? <ul className="mt-1 space-y-1">
                      {album.upgrades.map(upgrade => <li key={upgrade.representationId} className="break-words text-meta">
                        <StateChip tone="warning">{t("artistUpgrades.upgradeWanted")}</StateChip>{" "}
                        {t(upgrade.belowGoalTracks === 1 ? "artistUpgrades.belowGoalOne" : "artistUpgrades.belowGoal", { slot: upgrade.slotLabel, count: upgrade.belowGoalTracks })}
                      </li>)}
                    </ul> : <p className="mt-1 text-meta text-ink-3">{t("artistUpgrades.noEvidence")}</p>}
                    <ExactTime at={album.lastSearch?.at} className="mt-1 block break-words text-meta text-ink-3">{lastSearchLabel(album.lastSearch)}</ExactTime>
                  </div>
                  <MusicRepresentationReadiness albumId={album.albumId} albumTitle={album.title || t("artistUpgrades.untitled")} />
                </li>
              ))}
            </ul>
          )}
          <nav aria-label={t("artistUpgrades.pagination")} className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Button variant="secondary" disabled={offset === 0 || status.isFetching} onClick={() => setOffset(value => Math.max(0, value - 25))}>{t("musicLibraryPage.previousPage")}</Button>
            <p className="text-meta text-ink-3">{t("artistUpgrades.page", { start: status.data.albums.length ? offset + 1 : 0, end: offset + status.data.albums.length, total: status.data.total })}</p>
            <Button variant="secondary" disabled={offset + status.data.limit >= status.data.total || status.isFetching} onClick={() => setOffset(value => value + 25)}>{t("musicLibraryPage.nextPage")}</Button>
          </nav>
        </>}
    </>
  );
}
