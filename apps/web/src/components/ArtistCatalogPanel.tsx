import { Link } from "@tanstack/react-router";
import { ArtistSourceMatch } from "./ArtistSourceMatch.js";
import { formatDateTime } from "../lib/format.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, canOperate } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { SearchArtwork } from "./SearchArtwork.js";
import { ArtistFollowSetting } from "./ArtistFollowSetting.js";
import { t } from "../i18n/messages.js";

type Generation = {
  id: string;
  status: string;
  cursor: number;
  providerTotal: number | null;
  receivedCount: number;
  skippedCount: number;
  duplicateCount: number;
  error: string | null;
  completedAt: string | null;
  updatedAt: string;
};
type CatalogStatus = {
  current: Generation | null;
  last: Generation | null;
  activeGenerationId: string | null;
};
type Page = {
  generationId: string | null;
  status: string | null;
  total: number;
  offset: number;
  limit: number;
  entries: {
    mbid: string;
    title: string;
    primaryType: string | null;
    secondaryTypes: string[];
    firstReleaseDate: string | null;
    inLibrary: boolean;
    coverUrl: string | null;
  }[];
};

export function ArtistCatalogPanel({
  artistId,
  artistName,
  musicbrainzId,
}: {
  artistId: string;
  artistName: string;
  musicbrainzId: string | null;
}) {
  const session = useSession(),
    qc = useQueryClient();
  const [offset, setOffset] = useState(0);
  const status = useQuery({
    queryKey: ["artist-catalog-status", artistId],
    queryFn: () => api<CatalogStatus>(`/music/artists/${artistId}/catalog/status`),
    refetchInterval: (query) => (query.state.data?.activeGenerationId ? 3000 : 15000),
  });
  const current = status.data?.current,
    last = status.data?.last;
  const generation = current?.id ?? last?.id ?? null;
  const active = Boolean(status.data?.activeGenerationId);
  const page = useQuery({
    queryKey: ["artist-catalog", artistId, generation, offset, last?.status, last?.cursor],
    queryFn: () => api<Page>(`/music/artists/${artistId}/catalog?offset=${offset}&limit=100`),
    enabled: status.isSuccess,
  });
  const refresh = useMutation({
    mutationFn: () =>
      api<{ generationId: string; jobId: string; reused: boolean }>(
        `/music/artists/${artistId}/catalog/refresh`,
        { method: "POST" }
      ),
    onSuccess: () => {
      setOffset(0);
      void qc.invalidateQueries({ queryKey: ["artist-catalog-status", artistId] });
      void qc.invalidateQueries({ queryKey: ["artist-catalog", artistId] });
    },
  });
  const admin = session.data?.user.role === "admin";
  // refreshing the observed catalog is operational: an operator may run it (TODO 322)
  const operate = canOperate(session.data?.user.role);
  const failed = last?.status === "failed" || last?.status === "incomplete";
  return (
    <section
      aria-labelledby="artist-catalog-title"
      className="mt-6 border border-rule bg-raised p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="artist-catalog-title" className="text-body font-semibold">{t("artistCatalogPanel.observedArtistCatalog")}</h2>
        <Button
          variant="secondary"
          disabled={
            !operate ||
            !musicbrainzId ||
            active ||
            refresh.isPending ||
            !status.isSuccess ||
            Boolean(status.error)
          }
          onClick={() => refresh.mutate()}
        >
          {refresh.isPending
            ? t("artistCatalogPanel.startingRefresh")
            : active
              ? t("artistCatalogPanel.refreshingCatalog")
              : failed
                ? t("artistCatalogPanel.retryCatalogRefresh")
                : t("artistCatalogPanel.refreshCatalog")}
        </Button>
      </div>
      <p className="mt-2 text-meta text-ink-3">{t("artistCatalogPanel.discoverReleaseGroupsFromMusicbrainz")}</p>
      <ArtistFollowSetting key={artistId} artistId={artistId} linked={!!musicbrainzId} />
      {!musicbrainzId && (
        <p className="mt-2 text-meta text-ink-2">{t("artistCatalogPanel.aLinkedMusicbrainzArtistIs")}</p>
      )}
      {!musicbrainzId && admin && <ArtistSourceMatch artistId={artistId} artistName={artistName} />}
      {!operate && (
        <p className="mt-2 text-meta text-ink-3">{t("artistCatalogPanel.anAdministratorOrOperatorCan")}</p>
      )}
      {status.isError && (
        <QueryErrorState
          error={status.error}
          onRetry={() => void status.refetch()}
          code="CATALOG_STATUS"
        />
      )}
      {refresh.isError && (
        <QueryErrorState
          error={refresh.error}
          onRetry={() => {
            void status.refetch();
            refresh.reset();
          }}
          code="CATALOG_REFRESH"
        />
      )}
      <div role="status" className="mt-3 space-y-1 text-meta">
        {current?.completedAt ? (
          <p>{t("artistCatalogPanel.lastSuccessfulScan", { value: formatDateTime(current.completedAt) })}</p>
        ) : (
          <p>{t("artistCatalogPanel.noSuccessfulCatalogScanYet")}</p>
        )}
        {active && last && (
          <p>{t("artistCatalogPanel.observedOfReleaseGroupsProgress", { receivedCount: last.receivedCount, providerTotal: last.providerTotal ?? t("residual.an_unknown_number_of_056b9d") })}</p>
        )}
        {last?.error && (
          <p className="text-danger">
            {last.error} {last.skippedCount > 0 ? t("artistCatalogPanel.skipped", { skippedCount: last.skippedCount }) : ""}
            {last.duplicateCount > 0 ? t("artistCatalogPanel.duplicates", { duplicateCount: last.duplicateCount }) : ""}
          </p>
        )}
        {current && last?.id !== current.id && (
          <p>{t("artistCatalogPanel.showingThePreviousSuccessfulCatalog", { value: active ? t("artistCatalogPanel.running") : t("artistCatalogPanel.unfinished") })}</p>
        )}
      </div>
      {page.isError && (
        <QueryErrorState
          error={page.error}
          onRetry={() => void page.refetch()}
          code="CATALOG_PAGE"
        />
      )}
      {page.isPending && status.isSuccess && <p className="mt-3 text-meta">{t("artistCatalogPanel.loadingCatalog")}</p>}
      {page.data && (
        <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-meta">
            <span>
              {page.data.total
                ? t("residual.value0_value1_of_value2_observed_release_groups_9052b8", { value0: offset + 1, value1: Math.min(offset + 100, page.data.total), value2: page.data.total })
                : t("artistCatalogPanel.noReleaseGroupsInThis")}
            </span>
            <div className="flex gap-2">
              <Button
                variant="ghost"
                disabled={offset === 0 || page.isFetching}
                onClick={() => setOffset(Math.max(0, offset - 100))}
              >{t("artistCatalogPanel.previousCatalogPage")}</Button>
              <Button
                variant="ghost"
                disabled={offset + 100 >= page.data.total || page.isFetching}
                onClick={() => setOffset(offset + 100)}
              >{t("artistCatalogPanel.nextCatalogPage")}</Button>
            </div>
          </div>
          <ul className="mt-2 divide-y divide-rule" aria-label={t("artistCatalogPanel.observedReleaseGroups")}>
            {page.data.entries.map((entry) => (
              <li key={entry.mbid} className="flex items-center gap-3 py-2">
                <SearchArtwork url={entry.coverUrl} className="h-10 w-10" />
                <div className="min-w-0 flex-1">
                  <p className="break-words text-ui font-medium">{entry.title}</p>
                  <p className="break-words text-meta text-ink-3">
                    {entry.firstReleaseDate ?? t("artistCatalogPanel.dateUnknown")} -{" "}
                    {entry.primaryType ?? t("artistCatalogPanel.typeUnknown")}
                    {entry.secondaryTypes.length ? ` / ${entry.secondaryTypes.join(", ")}` : ""}
                  </p>
                </div>
                <span className="shrink-0 text-meta text-ink-3">
                  {entry.inLibrary ? t("artistCatalogPanel.inLibrary") : t("artistCatalogPanel.notLinkedToLibrary")}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="mt-3 text-meta text-ink-3">{t("artistCatalogPanel.thisIsAnObservedScan")}
        <Link className="text-accent underline" to="/music">{t("artistCatalogPanel.musicDiscovery")}</Link>{t("artistCatalogPanel.toExplicitlySelectAlbumsFor")}</p>
    </section>
  );
}
