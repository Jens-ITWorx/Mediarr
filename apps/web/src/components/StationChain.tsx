import { Link } from "@tanstack/react-router";
import type { PipelineStationId, PipelineStationsResponse } from "@mediarr/contracts";
import { formatDateTime } from "../lib/format.js";
import { STATIONS, stationCount, stationNote } from "../lib/pipeline-stations.js";
import { t } from "../i18n/messages.js";
import { ChainLine } from "./ChainLine.js";
import { Tooltip } from "./ui/Tooltip.js";

/**
 * The chain: five stations a title passes, each a page of its own. It connects the pages and says
 * how many titles stand at each, from one source (GET /activity/stations); it holds no content of
 * the pages themselves. The note under a number shows for the current station, on hover or focus,
 * and whenever something needs attention.
 */
export function StationChain({
  current,
  data,
  failed,
}: {
  current: PipelineStationId | null;
  data: PipelineStationsResponse | undefined;
  failed: boolean;
}) {
  return (
    <nav aria-label={t("chain.label")} className="station-chain mx-auto px-4 pt-5 md:px-6">
      <div className="chain-figure">
      <ChainLine lit={STATIONS.map(({ id }) => data?.stations.find((entry) => entry.id === id)?.running === true)} />
      <ol className="flex">
        {STATIONS.map(({ id, to, label }, index) => {
          const station = data?.stations.find((entry) => entry.id === id);
          const active = id === current;
          const alert = (station?.attention ?? 0) > 0;
          const note =
            failed && !station ? t("chain.note.failed") : stationNote(station, data?.importedLastWeek ?? null);
          return (
            <li key={id} className="min-w-0 flex-1">
              <Tooltip
                content={
                  station?.measuredAt
                    ? t("chain.measuredAt", { time: formatDateTime(station.measuredAt) })
                    : undefined
                }
              >
                <Link
                  to={to}
                  aria-current={active ? "page" : undefined}
                  data-station={id}
                  data-alert={alert || undefined}
                  data-running={station?.running || undefined}
                  className="station group relative block pb-3 pr-1 sm:pr-3 outline-offset-4"
                >
                  <span className="block truncate text-label text-ink-3 sm:uppercase sm:tracking-label">
                    <span aria-hidden="true" className="max-sm:hidden">{`0${index + 1} / `}</span>
                    {t(label)}
                  </span>
                  <span
                    className={`mt-1 block text-stat font-light tabular-nums ${active ? "text-ink" : "text-ink-2 group-hover:text-ink"}`}
                  >
                    {stationCount(station)}
                  </span>
                  <span
                    className={`station-note truncate text-meta max-sm:sr-only sm:block ${alert ? "text-warning" : "text-ink-3"}`}
                  >
                    {note}
                  </span>
                </Link>
              </Tooltip>
            </li>
          );
        })}
      </ol>
      </div>
    </nav>
  );
}
