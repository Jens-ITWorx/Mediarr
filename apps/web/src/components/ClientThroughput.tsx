import { t } from "../i18n/messages.js";
import { formatBytes } from "../lib/format.js";
import { latestValue, sparklinePath, throughputTrend } from "../lib/sparkline.js";

const WIDTH = 64;
const HEIGHT = 16;

/**
 * VI011: the client's reported total download speed over the last 15 minutes as a sparkline,
 * with the latest value as text. Nothing is drawn until two observations exist.
 */
export function ClientThroughput({ samples }: { samples: { at: string; bps: number | null }[] | undefined }) {
  const values = (samples ?? []).map((sample) => sample.bps);
  const path = sparklinePath(values, WIDTH, HEIGHT);
  if (!path && latestValue(values) === null) return null;
  const newest = values.at(-1);
  const latest = typeof newest === "number" && Number.isFinite(newest) ? newest : null;
  const trend = throughputTrend(values);
  const label =
    latest === null
      ? t("clientThroughput.unknown")
      : t("clientThroughput.now", { speed: t("sn028.speed", { speed: formatBytes(latest) }) });
  return (
    <span className={`inline-flex items-center gap-1.5 text-meta ${trend === "stalled" ? "text-warning" : "text-ink-3"}`}>
      {path && (
        <svg width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true" className="shrink-0 overflow-visible">
          <path d={path} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
        </svg>
      )}
      <span>
        {label}
        {trend === "stalled" ? ` · ${t("clientThroughput.stalled")}` : ""}
      </span>
    </span>
  );
}
