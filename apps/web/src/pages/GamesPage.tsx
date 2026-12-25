import { GameFranchises } from "../components/GameFranchises.js";
import { GameWishlist } from "../components/GameWishlist.js";
import { IgdbBulkReview } from "../components/IgdbBulkReview.js";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { platformGlyph } from "../lib/platform-glyph.js";
import { UiIcon } from "../components/UiIcon.js";
import { api } from "../lib/api.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { platformTabs } from "../lib/game-platform-tabs.js";
import { useDebouncedValue } from "../lib/library-list.js";
import {
  Button,
  PosterCard,
  PosterGrid,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { ActiveFilterChips, activeFilter } from "../components/ActiveFilterChips.js";
import { LibraryFilterBar, MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { t } from "../i18n/messages.js";

interface GameRow {
  sizeBytes: number | null;
  id: string;
  title: string;
  /** AU-J01: the title without release number, region and language tags; absent on older servers */
  displayTitle?: string;
  posterUrl: string | null;
  platformId: string;
  platform: string;
  editionCount: number;
  /** Switch updates and DLC among the editions; absent on older servers */
  updateCount?: number;
  dlcCount?: number;
  fileCount: number;
  locationCount: number;
  totalBytes: number;
  /** OM096: regions of the editions; absent on older servers */
  regions?: string[];
}

interface GamesResult {
  games: GameRow[];
  total: number;
  /** `count` (OM093) is optional for older servers. */
  platforms: { id: string; name: string; count?: number }[];
  offset: number;
  limit: number;
}

/**
 * OM096: what tells two games apart on a card is platform and region; edition counts appear only
 * when there is more than one, and sizes stay in the table. Older servers keep the old line.
 */
function gameCardSubtitle(game: GameRow): string {
  if (!game.regions)
    return [
      game.platform,
      t(game.editionCount === 1 ? "games.card.editions.one" : "games.card.editions.other", { count: game.editionCount }),
      t(game.locationCount === 1 ? "games.card.locations.one" : "games.card.locations.other", { count: game.locationCount }),
      game.sizeBytes == null ? t("games.card.sizeUnknown") : formatBytes(game.sizeBytes),
    ].join(" · ");
  // Updates and DLC belong to the game; only real copies count as editions
  const extras = (game.updateCount ?? 0) + (game.dlcCount ?? 0);
  const copies = game.editionCount - extras;
  return [
    game.platform,
    game.regions.length ? game.regions.join(", ") : null,
    copies > 1 ? t("games.card.editions.other", { count: copies }) : null,
    copies === 0 && extras > 0 ? t("games.card.baseMissing") : null,
    game.dlcCount ? t("games.card.dlc", { count: game.dlcCount }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function gameState(game: GameRow) {
  return game.fileCount > 0 ? (
    <StateChip tone="neutral">
      {t(game.fileCount === 1 ? "games.files.one" : "games.files.other", { count: game.fileCount })}
    </StateChip>
  ) : (
    <StateChip tone="wanted">{t("games.noFile")}</StateChip>
  );
}

const PLATFORM_KEY = "mediarr.games.platform";

function readStoredPlatform(): string {
  try {
    return localStorage.getItem(PLATFORM_KEY) ?? "";
  } catch {
    return "";
  }
}

function storePlatform(value: string): void {
  try {
    if (value) localStorage.setItem(PLATFORM_KEY, value);
    else localStorage.removeItem(PLATFORM_KEY);
  } catch {
    /* private mode: the tab lasts for this page load */
  }
}

export function GamesPage() {
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.games.sizeOrder");
  const [query, setQuery] = useState("");
  // OM093 — the last chosen platform tab is remembered per browser
  const [platform, setPlatformState] = useState(() => readStoredPlatform());
  const setPlatform = (value: string): void => {
    setPlatformState(value);
    storePlatform(value);
  };
  const [offset, setOffset] = useState(0);
  const search = useDebouncedValue(query, 250);
  const games = useQuery({
    queryKey: ["games", search, platform, offset, sizeOrder],
    queryFn: ({ signal }) =>
      api<GamesResult>(
        `/games?${new URLSearchParams({
          ...(search ? { query: search } : {}),
          ...(platform ? { platform } : {}),
          ...(sizeOrder === "default" ? {} : { sort: "size", order: sizeOrder }),
          offset: String(offset),
          limit: "100",
        })}`,
        { signal }
      ),
    refetchInterval: 10000,
  });

  return (
    <MediaLibraryStack
      title={t("games.title")}
      subtitle={t("games.subtitle")}
      storageKey="mediarr.games.density"
      query={games}
      count={games.data?.total}
      isEmpty={(data) => data.games.length === 0}
      emptyText={query || platform ? t("games.empty.filtered") : t("games.empty.none")}
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <Link
            to="/workbench"
            className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
          >
            {t("games.importExisting")}
          </Link>
          <Link
            to="/integrations"
            hash="igdb-credentials"
            className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
          >
            {t("games.igdb")}
          </Link>
        </div>
      }
      toolbar={
        <>
        <LibraryFilterBar>
          <TextInput
            type="search"
            aria-label={t("games.search")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setOffset(0);
            }}
            placeholder={t("games.search.placeholder")}
            className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
          />
          <div
            role="group"
            aria-label={t("games.platform")}
            className="flex max-w-full flex-wrap items-center gap-1 basis-full"
          >
            {platformTabs(games.data?.platforms ?? [], platform).map((item) => (
              <Button
                key={item.id || "all"}
                variant={platform === item.id ? "primary" : "ghost"}
                aria-pressed={platform === item.id}
                onClick={() => {
                  setPlatform(item.id);
                  setOffset(0);
                }}
              >
                {item.id ? <UiIcon name={platformGlyph(item.name)} className="text-meta" /> : null}
                {item.id ? item.name : t("games.platform.all")}
                {item.count !== undefined ? (
                  <span className={platform === item.id ? "" : "text-ink-3"}>
                    {formatNumber(item.count)}
                  </span>
                ) : null}
              </Button>
            ))}
          </div>
          <SizeSort label={t("games.sort")} value={sizeOrder} onChange={value => { setSizeOrder(value); setOffset(0); }} />
          {(query || platform) && (
            <Button
              variant="ghost"
              onClick={() => {
                setQuery("");
                setPlatform("");
                setOffset(0);
              }}
            >
              {t("games.clearFilters")}
            </Button>
          )}
          {games.data && (
            <span className="ml-auto text-meta text-ink-3" role="status">
              {t("games.range", {
                range: games.data.games.length
                  ? `${games.data.offset + 1}–${games.data.offset + games.data.games.length}`
                  : "0",
                total: formatNumber(games.data.total),
              })}
            </span>
          )}
        </LibraryFilterBar>
        <ActiveFilterChips
          filters={[
            activeFilter("search", query.trim() !== "", t("library.filters.search", { value: query.trim() }), () => {
              setQuery("");
              setOffset(0);
            }),
            activeFilter(
              "platform",
              platform !== "",
              games.data?.platforms.find((item) => item.id === platform)?.name ?? platform,
              () => {
                setPlatform("");
                setOffset(0);
              },
            ),
          ]}
        />
        {/* OM101: games grouped by IGDB franchise across platforms */}
        <GameFranchises />
        <GameWishlist />
        {/* OM091: link covers for games without an IGDB match, here where they are missing */}
        <IgdbBulkReview />
        </>
      }
      renderTable={(data) => (
        <div>
          <div className="border-t border-rule">
            <LibraryTable minWidth={860}>
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  <th className="py-2 pr-3 font-medium">{t("games.col.title")}</th>
                  <th className="w-40 py-2 pr-3 font-medium">{t("games.platform")}</th>
                  <th className="w-24 py-2 pr-3 text-right font-medium">{t("games.col.editions")}</th>
                  <th className="w-24 py-2 pr-3 text-right font-medium">{t("games.col.files")}</th>
                  <th className="w-24 py-2 pr-3 text-right font-medium">{t("games.col.locations")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("games.col.size")}</th>
                  <th className="w-28 py-2 text-right font-medium">{t("games.col.state")}</th>
                </tr>
              </thead>
              <tbody>
                {data.games.map((game) => (
                  <tr key={game.id} className="border-b border-rule align-middle hover:bg-interactive/30">
                    <td className="py-2 pr-3">
                      <Link
                        to="/games/$id"
                        params={{ id: game.id }}
                        className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {game.displayTitle ?? game.title}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 text-ink-2">{game.platform}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{game.editionCount}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{game.fileCount}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{game.locationCount}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{game.sizeBytes == null ? t("games.size.unknown") : formatBytes(game.sizeBytes)}</td>
                    <td className="py-2 text-right">{gameState(game)}</td>
                  </tr>
                ))}
              </tbody>
            </LibraryTable>
          </div>
          <Pagination
            offset={offset}
            pageSize={100}
            count={data.games.length}
            total={data.total}
            busy={games.isFetching}
            onOffset={setOffset}
          />
        </div>
      )}
      renderGrid={(data, dense) => (
        <div>
          <PosterGrid dense={dense} minCardWidth={190}>
            {data.games.map((game) => (
              <Link
                key={game.id}
                to="/games/$id"
                params={{ id: game.id }}
                className="block rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  aspect="game"
                  title={game.displayTitle ?? game.title}
                  posterUrl={game.posterUrl}
                  subtitle={gameCardSubtitle(game)}
                  state={gameState(game)}
                  badge={game.platform || null}
                  badgeIcon={platformGlyph(game.platform)}
                />
              </Link>
            ))}
          </PosterGrid>
          <Pagination
            offset={offset}
            pageSize={100}
            count={data.games.length}
            total={data.total}
            busy={games.isFetching}
            onOffset={setOffset}
          />
        </div>
      )}
    />
  );
}

function Pagination({
  offset,
  pageSize,
  count,
  total,
  busy,
  onOffset,
}: {
  offset: number;
  pageSize: number;
  count: number;
  total: number;
  busy: boolean;
  onOffset: (offset: number) => void;
}) {
  return (
    <nav aria-label={t("games.pagination")} className="mt-3 flex items-center justify-between gap-3 border-t border-rule pt-2">
      <Button
        variant="secondary"
        disabled={offset === 0 || busy}
        onClick={() => onOffset(Math.max(0, offset - pageSize))}
      >
        {t("games.page.previous")}
      </Button>
      <span className="text-meta text-ink-3">
        {t("games.range", {
          range: count ? `${offset + 1}–${offset + count}` : "0",
          total: formatNumber(total),
        })}
      </span>
      <Button
        variant="secondary"
        disabled={offset + count >= total || busy}
        onClick={() => onOffset(offset + pageSize)}
      >
        {t("games.page.next")}
      </Button>
    </nav>
  );
}
