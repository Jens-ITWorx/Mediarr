import { QueryErrorState } from "./ui/index.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { StateChip } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { MeasuredFreeSpaceForecast } from "./MeasuredFreeSpaceForecast.js";
import { parseFreeSpaceForecast } from "../lib/free-space-forecast.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { expectedFullDate, monthPart, storageSegments } from "../lib/storage-segments.js";
import { chartColorClass } from "../lib/chart-palette.js";
import { formatDay, isoLocalDate } from "../lib/calendar.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";

const DOMAIN_LABEL: Record<string, MessageKey> = {
  movie: "wanted.domain.movie",
  series: "wanted.domain.series",
  music: "wanted.domain.music",
  book: "wanted.domain.book",
  audiobook: "wanted.domain.audiobook",
  comic: "wanted.domain.comic",
  podcast: "wanted.domain.podcast",
  creator: "wanted.domain.creator",
  game: "wanted.domain.game",
};

/** VI067: the pool as one bar split over media types, other used space and free space, with a legend. */
function PoolUsageBar({ pool }: { pool: Budget["pools"][number] }) {
  const segments = storageSegments(pool);
  if (!segments.length) return null;
  const label = (segment: (typeof segments)[number]) =>
    segment.kind === "free"
      ? t("vi067.free")
      : segment.kind === "other"
        ? t("vi067.other")
        : segment.domain && DOMAIN_LABEL[segment.domain]
          ? t(DOMAIN_LABEL[segment.domain]!)
          : (segment.domain ?? t("vi067.unassigned"));
  const color = (segment: (typeof segments)[number]) =>
    segment.kind === "free"
      ? "bg-interactive"
      : segment.kind === "other"
        ? "bg-ink-3/50"
        : chartColorClass(segment.domain); // VI098: the shared chart palette, never gold or warning
  return (
    <figure className="grid gap-1.5">
      <figcaption className="sr-only">{t("vi067.caption")}</figcaption>
      <div aria-hidden="true" className="flex h-3 w-full overflow-hidden rounded-control border border-rule">
        {segments.map((segment) => (
          <span key={segment.key} className={`h-full ${color(segment)}`} style={{ width: `${segment.percent}%` }} />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-meta text-ink-2">
        {segments.map((segment) => (
          <li key={segment.key} className="inline-flex items-center gap-1">
            <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${color(segment)}`} />
            <span>{label(segment)}</span>
            <span className="text-ink-3">{formatBytes(segment.bytes)}</span>
          </li>
        ))}
      </ul>
    </figure>
  );
}

/** VI068: "Full around mid-December" from the 30-day growth; nothing when there is no forecast. */
function fullForecast(daysUntilFull: unknown): string | null {
  const date = expectedFullDate(daysUntilFull, new Date());
  if (!date) return null;
  const month = formatDay(isoLocalDate(date), { month: "long", ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" as const }) }, intlLocale(readUiLocale()));
  return t(`vi068.full.${monthPart(date)}`, { month });
}

interface Budget {
  pools: {
    device: string;
    capacityScope: "filesystem" | "pooled" | "unknown";
    capacityReason: "shfs-placement-unknown" | "capacity-unavailable" | null;
    tier: "hot" | "cold" | null;
    roots: { id: string; domain: string | null; path: string }[];
    totalBytes: number | null;
    freeBytes: number | null;
    reserveBytes: number | null;
    growthBytesPerDay: number;
    daysUntilReserve: number | null;
    /** VI068 (optional on older servers) */
    daysUntilFull?: number | null;
    /** VI067 (optional on older servers) */
    usage?: { domain: string | null; bytes: number }[];
    /** FE004 (optional on older servers) */
    freeSpaceForecast?: unknown;
    state: "ok" | "watch" | "low" | "unknown";
  }[];
  placement: { domain: string; device: string; path: string; reason: string }[];
}

const TONE = { ok: "success", watch: "warning", low: "danger", unknown: "neutral" } as const;

/** Storage pools, reserve, growth and placement advice (TODO 357). Read-only; loads when opened. */
export function StorageBudgetPanel() {
  const session = useSession();
  const [open, setOpen] = useState(false);
  const admin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const budget = useQuery({
    queryKey: ["storage", "budget"],
    queryFn: () => api<Budget>("/storage/budget"),
    enabled: open && admin,
  });
  const setTier = useMutation({
    mutationFn: (input: { device: string; tier: "hot" | "cold" | null }) =>
      api("/storage/tiers", { method: "PUT", body: JSON.stringify(input) }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["storage", "budget"] }),
  });
  if (!admin) return null;
  return (
    <details
      className="mt-3 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("storageBudgetPanel.storagePoolsAndPlacement")}</summary>
      <div className="mt-2 grid gap-3 text-ui">
        <p className="text-ink-3">{t("storageBudgetPanel.libraryRootsGroupedByFilesystem")}</p>
        {budget.isPending && open && <p role="status">{t("storageBudgetPanel.loading")}</p>}
        {setTier.isError && <p role="alert" className="text-danger">{setTier.error.message || t("settings.error.request")}</p>}
        {budget.error && <QueryErrorState error={budget.error} onRetry={() => void budget.refetch()} />}
        {budget.data?.pools.map((pool) => (
          <section
            key={pool.device}
            aria-label={t("storageBudgetPanel.pool", { device: pool.device })}
            className="grid gap-1 rounded-control border border-rule p-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <StateChip tone={TONE[pool.state]}>{t(({ ok: "indexersPage.ok", watch: "residual.watch_baed83", low: "residual.low_6c1ff0", unknown: "comicsPage.unknown" } as const)[pool.state])}</StateChip>
              <label className="flex items-center gap-1 text-meta">
                <span className="text-ink-3">{t("storageBudgetPanel.tier")}</span>
                <select
                  value={pool.tier ?? ""}
                  disabled={setTier.isPending}
                  onChange={(event) =>
                    setTier.mutate({
                      device: pool.device,
                      tier: (event.target.value || null) as "hot" | "cold" | null,
                    })
                  }
                  className="rounded-control border border-rule bg-raised px-1 py-0.5"
                >
                  <option value="">{t("storageBudgetPanel.none")}</option>
                  <option value="hot">{t("storageBudgetPanel.hotNewMediaFirst")}</option>
                  <option value="cold">{t("storageBudgetPanel.coldLongTail")}</option>
                </select>
              </label>
              <span>
                <span className="font-medium">{pool.capacityScope === "pooled" ? t("residual.aggregate_pool_capacity_281a22") : pool.capacityScope === "filesystem" ? t("residual.filesystem_capacity_b12161") : t("residual.capacity_unknown_64e2af")}{" · "}</span>
                {pool.freeBytes !== null && pool.totalBytes !== null
                  ? t("storageBudgetPanel.freeOf", { formatBytes: formatBytes(pool.freeBytes), formatBytes2: formatBytes(pool.totalBytes) })
                  : t("storageBudgetPanel.spaceUnknown")}
                {pool.reserveBytes !== null ? t("storageBudgetPanel.reserve", { formatBytes: formatBytes(pool.reserveBytes) }) : ""}
              </span>
            </div>
            <PoolUsageBar pool={pool} />
            {fullForecast(pool.daysUntilFull) && (
              <p className="inline-flex items-center gap-1 text-ink-2">
                <UiIcon name="event" className="text-meta" />
                {fullForecast(pool.daysUntilFull)}
              </p>
            )}
            <MeasuredFreeSpaceForecast forecast={parseFreeSpaceForecast(pool.freeSpaceForecast)} />
            {pool.capacityReason && <p className="text-ink-3">{pool.capacityReason === "shfs-placement-unknown" ? t("residual.this_pooled_filesystem_reports_aggregate_free_space__68245f") : t("residual.filesystem_capacity_could_not_be_verified_reserve_fo_453a1e")}</p>}
            <p className="text-ink-3">{t("storageBudgetPanel.growthDay", { formatBytes: formatBytes(pool.growthBytesPerDay), value: pool.capacityScope !== "filesystem"
                ? t("residual.reserve_forecast_unavailable_57cc08")
                : pool.daysUntilReserve === null
                ? t("residual.no_recent_growth_03db96")
                : pool.daysUntilReserve === 0
                  ? t("residual.below_its_reserve_eb4ec4")
                  : t("residual.about_value0_days_until_the_reserve_7b0633", { value0: pool.daysUntilReserve }) })}
            </p>
            <ul className="text-meta">
              {pool.roots.map((root) => (
                <li key={root.id} className="break-all font-mono">
                  {root.domain ?? root.id} — {root.path}
                </li>
              ))}
            </ul>
          </section>
        ))}
        {budget.data && budget.data.placement.length > 0 && (
          <section aria-label={t("storageBudgetPanel.placementAdvice")}>
            <h4 className="font-semibold">{t("storageBudgetPanel.whereNewMediaGoes")}</h4>
            <ul className="mt-1 grid gap-0.5 text-meta">
              {budget.data.placement.map((entry) => (
                <li key={entry.domain} className="break-words">
                  <span className="font-medium">{entry.domain}</span> →{" "}
                  <span className="font-mono">{entry.path}</span>
                  <span className="text-ink-3"> · {entry.reason}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </details>
  );
}
