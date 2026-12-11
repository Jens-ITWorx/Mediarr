import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import {
  histogram,
  newlyOutside,
  percentile,
  valuesFor,
  type QualitySizeSummary,
  type SizeUnit,
} from "../lib/quality-size-histogram.js";
import { SIZE_SLIDER_BOUNDS } from "../lib/size-limit-runtime.js";

export type QualitySizes = Record<string, QualitySizeSummary>;

/** ST033: loaded only when the administrator asks for it, never on page load. */
export function useQualitySizes(enabled: boolean) {
  return useQuery({
    queryKey: ["policy", "quality-sizes"],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: () => api<{ qualities: QualitySizes }>("/policy/quality-sizes"),
  });
}

/**
 * ST033: a small histogram of the library's real sizes for one quality, on the same 0…max scale as
 * the size sliders, with the current minimum and maximum drawn as lines.
 */
export function QualitySizeHistogram({
  quality,
  summary,
  unit,
  min,
  max,
}: {
  quality: string;
  summary: QualitySizeSummary | undefined;
  unit: SizeUnit;
  min: number | null | undefined;
  max: number | null | undefined;
}) {
  if (!summary || summary.files === 0)
    return <p className="text-meta text-ink-3">{t("st033.noFiles", { quality })}</p>;
  const values = valuesFor(summary, unit);
  if (values.length === 0)
    return <p className="text-meta text-ink-3">{t("st033.noDurations", { quality, files: formatNumber(summary.files) })}</p>;
  const axisMax = SIZE_SLIDER_BOUNDS[unit].max;
  const counts = histogram(values, axisMax);
  const peak = Math.max(...counts, 1);
  const width = 240;
  const height = 36;
  const barWidth = width / counts.length;
  const x = (value: number) => Math.min(width, Math.max(0, (value / axisMax) * width));
  const median = percentile(values, 0.5);
  const low = percentile(values, 0.1);
  const high = percentile(values, 0.9);
  const unitLabel = unit === "GiB" ? "GiB" : "MiB/min";
  const summaryText = t(summary.sampled ? "st033.summarySampled" : "st033.summary", {
    files: formatNumber(unit === "GiB" ? summary.files : values.length),
    median: formatNumber(median ?? 0),
    low: formatNumber(low ?? 0),
    high: formatNumber(high ?? 0),
    unit: unitLabel,
  });
  return (
    <figure className="grid gap-2">
      <div className="w-60 max-w-full">
        <svg
          role="img"
          aria-label={t("st033.chartLabel", { quality, summary: summaryText })}
          viewBox={`0 0 ${width} ${height}`}
          className="block h-auto w-full text-info"
        >
          {counts.map((count, index) => {
            const barHeight = count === 0 ? 0 : Math.max(2, (count / peak) * (height - 2));
            return (
              <rect
                key={index}
                x={index * barWidth + 0.5}
                y={height - barHeight}
                width={Math.max(1, barWidth - 1)}
                height={barHeight}
                fill="currentColor"
                opacity={0.55}
              />
            );
          })}
          {min != null && <line x1={x(min)} x2={x(min)} y1={0} y2={height} stroke="var(--color-ink-2)" strokeWidth={1.5} strokeDasharray="3 2" />}
          {max != null && <line x1={x(max)} x2={x(max)} y1={0} y2={height} stroke="var(--color-danger)" strokeWidth={1.5} />}
        </svg>
        <div className="flex justify-between gap-2 text-meta tabular-nums text-ink-3">
          <span>{formatNumber(0)}</span>
          <span>{`${formatNumber(axisMax)} ${unitLabel}`}</span>
        </div>
      </div>
      <figcaption className="text-meta text-ink-3">
        {summaryText}
        {unit === "MiB/min" && summary.withoutDuration > 0 && (
          <> {t("st033.withoutDuration", { count: formatNumber(summary.withoutDuration) })}</>
        )}
        {(min != null || max != null) && (
          <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
            {min != null && <li className="flex items-center gap-1.5">
              <span aria-hidden="true" className="w-4 border-t-2 border-dashed border-ink-2" />
              {`${t("policyExperience.minimum")} (${formatNumber(min)} ${unitLabel})`}
            </li>}
            {max != null && <li className="flex items-center gap-1.5">
              <span aria-hidden="true" className="w-4 border-t-2 border-danger" />
              {`${t("policyExperience.maximum")} (${formatNumber(max)} ${unitLabel})`}
            </li>}
          </ul>
        )}
      </figcaption>
    </figure>
  );
}

interface OutsideResponse {
  total: number;
  withoutDuration: number;
  items: {
    kind: "movie" | "episode";
    titleId: string;
    title: string;
    episode: string | null;
    value: number;
    side: "below" | "above";
  }[];
}

/**
 * ST034: warns before saving when a changed range puts existing files of this quality outside it,
 * with the list of those files one click away.
 */
export function QualitySizeWarning({
  quality,
  summary,
  unit,
  saved,
  next,
}: {
  quality: string;
  summary: QualitySizeSummary | undefined;
  unit: SizeUnit;
  saved: { unit: SizeUnit; min: number | null; max: number | null };
  next: { min: number | null; max: number | null };
}) {
  const [open, setOpen] = useState(false);
  const change = summary ? newlyOutside(summary, unit, saved, next) : null;
  const list = useQuery({
    queryKey: ["policy", "quality-sizes", "outside", quality, unit, next.min, next.max],
    enabled: open && change !== null,
    queryFn: () => {
      const params = new URLSearchParams({ quality, unit });
      if (next.min != null) params.set("min", String(next.min));
      if (next.max != null) params.set("max", String(next.max));
      return api<OutsideResponse>(`/policy/quality-sizes/outside?${params.toString()}`);
    },
  });
  if (!change) return null;
  const parts = [
    change.above > 0 ? t("st034.above", { count: formatNumber(change.above), quality }) : null,
    change.below > 0 ? t("st034.below", { count: formatNumber(change.below), quality }) : null,
  ].filter(Boolean);
  return (
    <div role="status" className="mt-1 rounded-control border-l-4 border-warning bg-warning/10 px-2 py-1 text-meta text-ink-2">
      <p>
        {change.estimated ? t("st034.estimated") + " " : ""}
        {parts.join(" ")} {t("st034.consequence")}
      </p>
      <details onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}>
        <summary className="cursor-pointer text-ink">{t("st034.showFiles")}</summary>
        {list.isPending && open && <p className="text-ink-3">{t("st034.loading")}</p>}
        {list.isError && <p role="alert" className="text-danger">{list.error.message}</p>}
        {list.data && (
          <>
            <ul className="mt-1 max-h-48 overflow-y-auto">
              {list.data.items.map((item, index) => (
                <li key={`${item.titleId}:${item.episode ?? ""}:${index}`}>
                  {item.kind === "movie" ? (
                    <Link to="/movie/$id" params={{ id: item.titleId }} className="underline underline-offset-2">{item.title}</Link>
                  ) : (
                    <Link to="/series/$id" params={{ id: item.titleId }} className="underline underline-offset-2">{`${item.title} ${item.episode ?? ""}`}</Link>
                  )}{" "}
                  · {formatNumber(item.value)} {unit} · {item.side === "above" ? t("st034.sideAbove") : t("st034.sideBelow")}
                </li>
              ))}
            </ul>
            {list.data.total > list.data.items.length && (
              <p className="text-ink-3">{t("st034.more", { shown: formatNumber(list.data.items.length), total: formatNumber(list.data.total) })}</p>
            )}
          </>
        )}
      </details>
    </div>
  );
}
