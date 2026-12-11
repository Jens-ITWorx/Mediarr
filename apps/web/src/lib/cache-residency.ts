import { t, type MessageKey } from "../i18n/messages.js";

/** FE120: the answer of `/insights/cache-residency` and the wording of the mover schedule. */
export interface CacheResidencyItem {
  fileId: string;
  title: string | null;
  owner: { kind: "movie" | "series"; id: string } | null;
  sizeBytes: number;
  discoveredAt: string;
}

export interface CacheResidency {
  configured: boolean;
  moverSchedule: string | null;
  moverRunning: boolean | null;
  windowDays: number;
  checked: number;
  onCacheFiles: number;
  onCacheBytes: number;
  items: CacheResidencyItem[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export function readCacheResidency(value: unknown): CacheResidency {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items) || typeof value.configured !== "boolean")
    throw new Error(t("cacheResidency.invalid"));
  return {
    configured: value.configured,
    moverSchedule: typeof value.moverSchedule === "string" ? value.moverSchedule : null,
    moverRunning: typeof value.moverRunning === "boolean" ? value.moverRunning : null,
    windowDays: num(value.windowDays) || 14,
    checked: num(value.checked),
    onCacheFiles: num(value.onCacheFiles),
    onCacheBytes: num(value.onCacheBytes),
    items: value.items.filter(isRecord).flatMap((row): CacheResidencyItem[] => {
      if (typeof row.fileId !== "string") return [];
      const owner: CacheResidencyItem["owner"] =
        isRecord(row.owner) && (row.owner.kind === "movie" || row.owner.kind === "series") && typeof row.owner.id === "string"
          ? { kind: row.owner.kind, id: row.owner.id }
          : null;
      return [{ fileId: row.fileId, title: typeof row.title === "string" ? row.title : null, owner, sizeBytes: num(row.sizeBytes), discoveredAt: typeof row.discoveredAt === "string" ? row.discoveredAt : "" }];
    }),
  };
}

const WEEKDAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** The mover schedule in words for the common cron shapes; otherwise the raw cron line. */
export function describeMover(cron: string | null): string {
  if (!cron) return t("cacheResidency.moverUnknown");
  const parts = cron.trim().split(/\s+/);
  if (parts.length === 5) {
    const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
    const numeric = (value: string) => /^\d{1,2}$/.test(value);
    if (numeric(minute) && hour === "*" && dom === "*" && month === "*" && dow === "*")
      return t("cacheResidency.moverHourly", { minute: minute.padStart(2, "0") });
    if (numeric(minute) && numeric(hour) && month === "*") {
      const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
      if (dom === "*" && dow === "*") return t("cacheResidency.moverDaily", { time });
      if (dom === "*" && /^[0-7]$/.test(dow))
        return t("cacheResidency.moverWeekly", { time, day: t(`cacheResidency.day.${WEEKDAY_KEYS[Number(dow) % 7]!}` as MessageKey) });
      if (numeric(dom) && dow === "*") return t("cacheResidency.moverMonthly", { time, day: dom });
    }
  }
  return t("cacheResidency.moverCron", { cron });
}
