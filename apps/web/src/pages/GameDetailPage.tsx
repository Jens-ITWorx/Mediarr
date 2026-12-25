import { GamePlaytimeFallback } from "../components/GamePlaytimeFallback.js";
import type { DetailActivity } from "@mediarr/contracts";
import { hasActiveDetail, pollWhileActive } from "../lib/polling.js";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { GameDumpVerification } from "../components/GameDumpVerification.js";
import { GameScreenshots } from "../components/GameScreenshots.js";
import { useState } from "react";
import { useSession } from "../auth.js";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { gameFileFormat } from "../lib/game-file-format.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { sortBySize } from "../lib/size-sort.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  QueryErrorState,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { discSets } from "../lib/game-discs.js";
import { gameInfoFacts, readGameInfo } from "../lib/game-info.js";
import { baseGameMissing, orderByPart, type GamePart } from "../lib/game-parts.js";
import { editionsInRegion, gameRegionGroups } from "../lib/game-regions.js";

interface GameDetail {
  playtime?: unknown;
  screenshots?: unknown;
  activity?: DetailActivity;
  /** OM097: facts from the reviewed IGDB match; absent on older servers. */
  info?: unknown;
  game: {
    id: string;
    title: string;
    /** AU-J01: the title without release number, region and language tags; absent on older servers */
    displayTitle?: string;
    platformId: string;
    platform: string;
    monitored: boolean;
    posterUrl: string | null;
    sizeBytes?: number | null;
  };
  editions: {
    id: string;
    region: string | null;
    revision: string | null;
    discNumber: number | null;
    /** Switch: what this file is for the game; absent or null for other platforms */
    part?: GamePart | null;
    path: string | null;
    kind: "directory" | "file";
    sizeBytes: number | null;
    missing: boolean | null;
    availability: "observed" | "missing";
  }[];
}

function diskSizeLabel(bytes: number | null | undefined) {
  return typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0
    ? formatBytes(bytes)
    : t("gameDetailPage.unknown");
}

export function GameDetailPage() {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const [regionFilter, setRegionFilter] = useState<string | null | undefined>(undefined);
  const mutationsDisabled = !isAdmin || !observe.isSuccess || observe.data.observe;
  // Linking reviewed IGDB artwork stays possible under Observe: the server exempts the artwork
  // search and apply routes (metadata only, no files or monitoring change).
  const artworkDisabled = !isAdmin;
  const disabledReason = t("gameDetailPage.administratorAccessIsRequiredTo");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const { id } = useParams({ from: "/games/$id" });
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.games.editions.size-sort");
  const detail = useQuery({
    queryKey: ["game", id],
    queryFn: ({ signal }) => api<GameDetail>(`/games/${encodeURIComponent(id)}`, { signal }),
    refetchInterval: pollWhileActive(hasActiveDetail, 10_000),
  });
  const search = useMutation({
    mutationFn: (text: string) =>
      api<{
        candidates: {
          id: number;
          name: string;
          platforms: { id: number; name: string }[];
          posterUrl: string;
          reviewToken: string;
          first_release_date?: number;
        }[];
      }>(`/games/${id}/artwork/search`, {
        method: "POST",
        body: JSON.stringify({ query: text }),
      }),
  });
  const apply = useMutation({
    mutationFn: (reviewToken: string) =>
      api(`/games/${id}/artwork`, { method: "POST", body: JSON.stringify({ reviewToken }) }),
    onSuccess: () => {
      search.reset();
      setNotice(t("residual.reviewed_igdb_artwork_linked_e0fc93"));
      void qc.invalidateQueries({ queryKey: ["game", id] });
      void qc.invalidateQueries({ queryKey: ["games"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });

  if (detail.isPending)
    return <div className="mx-auto px-4 py-10 text-ink-3 md:px-5">{t("gameDetailPage.loadingGame")}</div>;
  if (detail.isError)
    return (
      <div className="mx-auto px-4 py-8 md:px-5">
        <QueryErrorState
          error={
            detail.error instanceof ApiRequestError && detail.error.status === 404
              ? new Error(t("gameDetailPage.thisGameCouldNotBe"))
              : detail.error
          }
          onRetry={() => void detail.refetch()}
          code="GAME"
        />
      </div>
    );

  const game = detail.data.game;
  const missing = detail.data.editions.filter(
    (edition) => edition.availability === "missing"
  ).length;
  const totalSizeLabel = diskSizeLabel(game.sizeBytes);
  const regionGroups = gameRegionGroups(detail.data.editions);
  const withoutBase = baseGameMissing(detail.data.editions);
  const partLabel = (edition: GameDetail["editions"][number]) =>
    edition.part
      ? edition.part.kind === "dlc"
        ? t("gameDetailPage.partDlc", { name: edition.part.name })
        : edition.part.kind === "update"
          ? edition.part.version
            ? t("gameDetailPage.partUpdateVersion", { version: edition.part.version })
            : t("gameDetailPage.partUpdate")
          : t("gameDetailPage.partBase")
      : t("gameDetailPage.edition2", { get: editionNumbers.get(edition.id) });
  const editions = sortBySize(
    orderByPart(editionsInRegion(detail.data.editions, regionFilter)),
    sizeOrder,
    (edition) => edition.sizeBytes,
    (edition) => edition.id
  );
  const discs = discSets(detail.data.editions);
  const discTotal = (edition: { region: string | null; revision: string | null }) =>
    discs.find((set) => set.label === [edition.region, edition.revision].filter(Boolean).join(" · "))?.total ?? 0;
  const editionNumbers = new Map(
    detail.data.editions.map((edition, index) => [edition.id, index + 1])
  );
  const info = readGameInfo(detail.data.info);
  return (
    <div className="mx-auto px-5 pb-16 md:px-6 2xl:px-4">
      <Breadcrumb items={[{ label: t("gameDetailPage.games"), href: "/games" }, { label: game.displayTitle ?? game.title }]} />
      <DetailHero
        title={game.displayTitle ?? game.title}
        posterUrl={game.posterUrl}
        meta={
          <span className="text-xs text-ink-3">
            {[game.platform, t("residual.value0_editions_locations_2b577c", { value0: detail.data.editions.length }), totalSizeLabel]
              .filter(Boolean)
              .join(" · ")}
          </span>
        }
        state={
          missing > 0 ? (
            <StateChip tone="warning">{t("gameDetailPage.missing", { missing })}</StateChip>
          ) : withoutBase ? (
            <StateChip tone="warning">{t("gameDetailPage.baseMissing")}</StateChip>
          ) : detail.data.editions.length > 0 ? (
            <StateChip tone="success">{t("gameDetailPage.available")}</StateChip>
          ) : (
            <StateChip tone="wanted">{t("gameDetailPage.noFiles")}</StateChip>
          )
        }
        actions={
          <div className="flex flex-wrap gap-1.5">
            <Link
              to="/workbench"
              className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
            >{t("gameDetailPage.discoverFiles")}</Link>
            <Link
              to="/integrations"
              hash="igdb-credentials"
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >{t("gameDetailPage.igdbSettings")}</Link>
            <LibraryDeletion kind="game" identityId={id} title={game.displayTitle ?? game.title} label={t("gameDetailPage.delete")} />
          </div>
        }
      />

      {notice && (
        <p role="status" className="mt-4 border-l-2 border-info bg-info/5 px-3 py-2 text-ui">
          {notice}
        </p>
      )}
      {observe.data?.observe && (
        <p className="mt-4 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2">{t("gameDetailPage.shadowObserveIsActiveLibrary")}</p>
      )}

      {/* OM097: what the game is comes first; the file report is one click away */}
      <section aria-labelledby="game-info-heading" className="mt-5 max-w-3xl">
        <h2 id="game-info-heading" className="text-title font-semibold">{t("gameInfo.heading")}</h2>
        {info ? (
          <>
            {gameInfoFacts(info).length > 0 && (
              <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-meta">
                {gameInfoFacts(info).map((fact) => (
                  <div key={fact.label} className="flex gap-1.5">
                    <dt className="text-ink-3">{t(`gameInfo.${fact.label}`)}</dt>
                    <dd className="text-ink">{fact.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            <p className="mt-2 whitespace-pre-line text-ui text-ink-2">{info.summary ?? t("gameInfo.noSummary")}</p>
            <p className="mt-1 text-meta text-ink-3">{t("gameInfo.source")}</p>
          </>
        ) : (
          <p className="mt-2 text-meta text-ink-3">{t("gameInfo.none")}</p>
        )}
      </section>

      <GamePlaytimeFallback value={detail.data.playtime} gameId={game.id} />
      <GameScreenshots key={id} value={detail.data.screenshots} title={game.displayTitle ?? game.title} />

      <details className="mt-5 border-t border-rule pt-2" open={missing > 0 || withoutBase || discs.some((set) => set.missing.length > 0) || detail.data.editions.length === 0}>
        <summary className="cursor-pointer py-1 text-title font-semibold">
          {t("gameDetailPage.localEditionsLocations")}{" "}
          <span className="text-meta font-normal text-ink-3">
            {t("gameDetailPage.records", { length: editions.length, totalSizeLabel })}
          </span>
        </summary>
      <section className="mt-2" aria-label={t("gameDetailPage.localEditionsLocations")}>
        <div className="mb-2 flex flex-wrap items-baseline justify-end gap-2 border-b border-rule pb-2">
          <SizeSort value={sizeOrder} onChange={setSizeOrder} label={t("gameDetailPage.sortLocations")} />
        </div>
        {detail.data.editions.length === 0 ? (
          <EmptyState
            title={t("gameDetailPage.noLocalLocationsAreLinked")}
            description={t("gameDetailPage.useDiscoverFilesToInspect")}
          />
        ) : (
          <>
            {/* OM098: regional dumps grouped per region; choosing one narrows the list */}
            {regionGroups.length > 1 && (
              <div role="group" aria-label={t("gameDetailPage.regionGroups")} className="mb-2 flex flex-wrap gap-1">
                <Button
                  variant={regionFilter === undefined ? "primary" : "ghost"}
                  aria-pressed={regionFilter === undefined}
                  className="px-2 text-meta"
                  onClick={() => setRegionFilter(undefined)}
                >
                  {t("gameDetailPage.allRegions")} <span>{detail.data.editions.length}</span>
                </Button>
                {regionGroups.map((group) => (
                  <Button
                    key={group.region ?? "unknown"}
                    variant={regionFilter === group.region ? "primary" : "ghost"}
                    aria-pressed={regionFilter === group.region}
                    className="px-2 text-meta"
                    onClick={() => setRegionFilter(group.region)}
                  >
                    <span>{group.region ?? t("gameDetailPage.unknownRegion")}</span> <span>{group.count}</span>
                    {group.missing > 0 ? <span className="text-ink-3">{t("gameDetailPage.regionMissing", { missing: group.missing })}</span> : null}
                  </Button>
                ))}
              </div>
            )}
            {withoutBase && (
              <p className="mb-2 flex items-center gap-2 rounded-panel border border-warning/50 bg-warning/10 px-3 py-2 text-meta text-ink">
                <StateChip tone="warning">{t("gameDetailPage.baseMissing")}</StateChip>
                {t("gameDetailPage.baseMissingHelp")}
              </p>
            )}
            {/* OM094: a missing disc makes the game unplayable, so it is named up front */}
            {discs
              .filter((set) => set.missing.length > 0)
              .map((set) => (
                <p
                  key={set.label}
                  className="mb-2 flex items-center gap-2 rounded-panel border border-warning/50 bg-warning/10 px-3 py-2 text-meta text-ink"
                >
                  <StateChip tone="warning">{t("gameDetailPage.discsIncomplete")}</StateChip>
                  {t("gameDetailPage.discsMissing", {
                    discs: set.missing.join(", "),
                    total: set.total,
                    set: set.label ? ` (${set.label})` : "",
                  })}
                </p>
              ))}
            <div
              role="region"
              aria-label={t("gameDetailPage.gameLocations")}
              tabIndex={0}
              className="hidden overflow-x-auto border-t border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent md:block"
            >
              <table className="w-full min-w-[900px] border-collapse text-meta">
                <thead>
                  <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                    <th className="py-1.5 pr-3 text-left font-medium">{t("gameDetailPage.edition")}</th>
                    <th className="w-32 py-1.5 pr-3 text-left font-medium">{t("gameDetailPage.region")}</th>
                    <th className="w-32 py-1.5 pr-3 text-left font-medium">{t("gameDetailPage.revision")}</th>
                    <th className="w-24 py-1.5 pr-3 text-right font-medium">{t("gameDetailPage.disc")}</th>
                    <th className="py-1.5 pr-3 text-left font-medium">{t("gameDetailPage.location")}</th>
                    <th className="w-24 py-1.5 pr-3 text-right font-medium">{t("gameDetailPage.size")}</th>
                    <th className="w-28 py-1.5 text-right font-medium">{t("gameDetailPage.state")}</th>
                  </tr>
                </thead>
                <tbody>
                  {editions.map((edition) => (
                    <tr
                      key={edition.id}
                      className="border-b border-rule align-middle hover:bg-interactive/30"
                    >
                      <td className="py-2 pr-3 font-medium">{partLabel(edition)}</td>
                      <td className="py-2 pr-3 text-ink-2">{edition.region ?? "—"}</td>
                      <td className="py-2 pr-3 text-ink-2">{edition.revision ?? "—"}</td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {edition.discNumber == null
                          ? "—"
                          : discTotal(edition) > 1
                            ? t("gameDetailPage.discOf", { disc: edition.discNumber, total: discTotal(edition) })
                            : edition.discNumber}
                      </td>
                      <td className="max-w-[34rem] py-2 pr-3">
                        <p
                          className="truncate font-mono text-meta text-ink-2"
                          title={edition.path ?? undefined}
                        >
                          {edition.path ?? t("gameDetailPage.noLocationRecorded")}
                        </p>
                        <p className="text-meta text-ink-3">
                          {edition.kind === "directory" ? t("gameDetailPage.folder") : t("gameDetailPage.file")}
                        </p>
                        {edition.kind === "file" && gameFileFormat(edition.path) && (
                          // OM099: what the format is and whether it is compressed
                          <p className="text-meta text-ink-3">
                            {t(`gameFileFormat.${gameFileFormat(edition.path)!.kind}`, { name: gameFileFormat(edition.path)!.name })}
                          </p>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {diskSizeLabel(edition.sizeBytes)}
                      </td>
                      <td className="py-2 text-right">
                        <StateChip
                          tone={edition.availability === "missing" ? "warning" : "success"}
                        >
                          {edition.availability === "missing" ? t("gameDetailPage.missing2") : t("gameDetailPage.observed")}
                        </StateChip>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="divide-y divide-rule border-y border-rule md:hidden">
              {editions.map((edition) => (
                <div key={edition.id} className="py-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-ui font-medium">
                        {[
                          edition.region,
                          edition.revision,
                          edition.discNumber != null ? t("residual.disc_value0_10a8f3", { value0: edition.discNumber }) : null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || partLabel(edition)}
                      </p>
                      <p className="mt-0.5 break-all font-mono text-meta text-ink-3">
                        {edition.path ?? t("gameDetailPage.noLocationRecorded")} ·{" "}
                        {diskSizeLabel(edition.sizeBytes)}
                      </p>
                      {edition.kind === "file" && gameFileFormat(edition.path) && (
                        <p className="mt-0.5 text-meta text-ink-3">
                          {t(`gameFileFormat.${gameFileFormat(edition.path)!.kind}`, { name: gameFileFormat(edition.path)!.name })}
                        </p>
                      )}
                    </div>
                    <StateChip tone={edition.availability === "missing" ? "warning" : "success"}>
                      {edition.availability === "missing" ? t("gameDetailPage.missing2") : t("gameDetailPage.observed")}
                    </StateChip>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
      </details>

      {isAdmin && <GameDumpVerification gameId={id} mutationsDisabled={mutationsDisabled} />}

      <details className="mt-5 border-y border-rule py-2">
        <summary className="cursor-pointer text-ui font-medium">{t("gameDetailPage.findOrReplaceGameArtwork")}</summary>
        <div className="mt-3">
          <p className="max-w-3xl text-meta text-ink-3">{t("gameDetailPage.searchIgdbVerifyTheTitle")}</p>
          {isAdmin ? (
            <form
              className="mt-3 flex flex-wrap gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                apply.reset();
                if (!artworkDisabled) search.mutate(query.trim() || (game.displayTitle ?? game.title));
              }}
            >
              <TextInput
                aria-label={t("gameDetailPage.igdbGameTitle")}
                placeholder={game.displayTitle ?? game.title}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                maxLength={200}
                disabled={search.isPending || apply.isPending || artworkDisabled}
                className="min-w-[min(100%,20rem)] flex-1 sm:max-w-md"
              />
              <Button
                type="submit"
                disabled={artworkDisabled || search.isPending || apply.isPending}
                title={artworkDisabled ? disabledReason : undefined}
              >
                {search.isPending ? t("gameDetailPage.searching") : t("gameDetailPage.searchIgdb")}
              </Button>
            </form>
          ) : (
            <p className="mt-2 text-meta text-ink-3">{t("gameDetailPage.anAdministratorCanSearchAnd")}</p>
          )}
          {search.isError && (
            <p role="alert" className="mt-2 text-danger">
              {search.error.message}
            </p>
          )}
          {apply.isError && (
            <p role="alert" className="mt-2 text-danger">
              {apply.error.message}
            </p>
          )}
          {search.isSuccess && search.data.candidates.length === 0 && (
            <p role="status" className="mt-2 text-meta text-ink-3">{t("gameDetailPage.noCoversMatchedThisTitle")}</p>
          )}
          {search.data && search.data.candidates.length > 0 && (
            <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
              {search.data.candidates.map((candidate) => (
                <li key={candidate.reviewToken} className="min-w-0 border border-rule p-2">
                  <img
                    src={candidate.posterUrl}
                    alt={t("gameDetailPage.coverFor", { name: candidate.name })}
                    className="mx-auto aspect-[3/4] w-full max-w-40 object-cover"
                    loading="lazy"
                  />
                  <h3 className="mt-2 truncate text-ui font-medium">{candidate.name}</h3>
                  <p className="mt-0.5 truncate text-meta text-ink-3">
                    {candidate.platforms.map((platform) => platform.name).join(" · ")}
                  </p>
                  <Button
                    className="mt-2 w-full"
                    disabled={artworkDisabled || apply.isPending || search.isPending}
                    onClick={() => apply.mutate(candidate.reviewToken)}
                  >{t("gameDetailPage.useCover")}</Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </div>
  );
}
