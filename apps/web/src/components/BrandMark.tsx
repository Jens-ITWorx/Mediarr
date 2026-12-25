import type { PipelineStationsResponse } from "@mediarr/contracts";
import { STATIONS } from "../lib/pipeline-stations.js";
import { CHAIN_HEIGHTS } from "../lib/chain-figure.js";

const X = [2.5, 7.25, 12, 16.75, 21.5];
const POINTS = CHAIN_HEIGHTS.map((height, index) => ({ x: X[index]!, y: 4.5 + height * 15 }));

/**
 * The mark: an M drawn by the chain itself, one corner per station. With live counts the corner of
 * a station that works turns to the system's colour and one that needs attention to the warning.
 */
export function BrandMark({ data, className = "h-6 w-6" }: { data?: PipelineStationsResponse | undefined; className?: string }) {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" className={`brand-mark shrink-0 ${className}`}>
      <polyline points={POINTS.map(({ x, y }) => `${x},${y}`).join(" ")} />
      {POINTS.map(({ x, y }, index) => {
        const station = data?.stations.find(({ id }) => id === STATIONS[index]!.id);
        const alert = (station?.attention ?? 0) > 0;
        return (
          <path
            key={STATIONS[index]!.id}
            data-alert={alert || undefined}
            data-running={(!alert && station?.running) || undefined}
            d={`M${x} ${y - 2.4} L${x + 2.4} ${y} L${x} ${y + 2.4} L${x - 2.4} ${y} Z`}
          />
        );
      })}
    </svg>
  );
}
