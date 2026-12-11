import { t } from "../i18n/messages.js";

/**
 * Storage insights (FE006, FE052, FE059, FE060, FE118): the shape `/insights/storage` returns and
 * the small decisions the panel makes with it. Everything is read-only; what the server cannot know
 * (how often something was played, files no media server reported) arrives as "unknown".
 */

export type InsightWatch = "partial" | "unwatched" | "unknown";

export interface StorageInsights {
  version: 1;
  generatedAt: string;
  playEvidence: boolean;
  largestUnwatched: { kind: "movie" | "series"; id: string; title: string; bytes: number; watch: InsightWatch; href: string }[];
  yields: {
    domain: string;
    files: number;
    bytes: number;
    playedFiles: number;
    playedBytes: number;
    unplayedBytes: number;
    unknownBytes: number;
  }[];
  growth: { months: string[]; rows: { month: string; domain: string; bytes: number }[] };
  quality: {
    domain: "movie" | "series";
    buckets: { family: QualityFamily; label: string; files: number; bytes: number }[];
    analysed: number;
    files: number;
  }[];
  hardlinks: {
    linkedFiles: number;
    savedBytes: number;
    copies: { paths: string[]; bytes: number; wastedBytes: number }[];
    copiesWastedBytes: number;
    unmeasuredFiles: number;
  };
}

export const QUALITY_FAMILIES = ["resolution", "hdr", "codec", "audio"] as const;
export type QualityFamily = (typeof QUALITY_FAMILIES)[number];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Validate the server response; a shape this page does not understand is an error, not a guess. */
export function readStorageInsights(value: unknown): StorageInsights {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.playEvidence !== "boolean" ||
    !Array.isArray(value.largestUnwatched) ||
    !Array.isArray(value.yields) ||
    !isRecord(value.growth) ||
    !Array.isArray(value.growth.months) ||
    !Array.isArray(value.growth.rows) ||
    !Array.isArray(value.quality) ||
    !isRecord(value.hardlinks) ||
    !count(value.hardlinks.savedBytes) ||
    !Array.isArray(value.hardlinks.copies)
  )
    throw new Error(t("storageInsights.invalid"));
  for (const row of value.largestUnwatched)
    if (!isRecord(row) || typeof row.title !== "string" || !count(row.bytes) || typeof row.href !== "string" || !row.href.startsWith("/"))
      throw new Error(t("storageInsights.invalid"));
  for (const row of value.yields)
    if (!isRecord(row) || typeof row.domain !== "string" || !count(row.files) || !count(row.bytes))
      throw new Error(t("storageInsights.invalid"));
  return value as unknown as StorageInsights;
}

/** FE052: share of files played, or null when no media server reports on this domain. */
export function yieldShare(row: Pick<StorageInsights["yields"][number], "files" | "playedFiles" | "unknownBytes" | "bytes">): number | null {
  if (row.files === 0 || row.unknownBytes >= row.bytes) return null;
  return row.playedFiles / row.files;
}

/** FE060: one stacked column per month; domains ordered by their yearly total, biggest first. */
export function growthColumns(growth: StorageInsights["growth"]) {
  const totals = new Map<string, number>();
  for (const row of growth.rows) totals.set(row.domain, (totals.get(row.domain) ?? 0) + row.bytes);
  const domains = [...totals.entries()].filter(([, bytes]) => bytes > 0).sort((a, b) => b[1] - a[1]).map(([domain]) => domain);
  const columns = growth.months.map((month) => {
    const parts = domains.map((domain) => ({
      domain,
      bytes: growth.rows.filter((row) => row.month === month && row.domain === domain).reduce((sum, row) => sum + row.bytes, 0),
    }));
    return { month, parts, total: parts.reduce((sum, part) => sum + part.bytes, 0) };
  });
  const max = columns.reduce((top, column) => Math.max(top, column.total), 0);
  return { domains, columns, max, yearTotal: [...totals.values()].reduce((sum, bytes) => sum + bytes, 0) };
}

const ORDER: Record<QualityFamily, string[]> = {
  resolution: ["2160p", "1080p", "720p", "sd", "unknown"],
  hdr: ["dv", "hdr", "sdr", "unknown"],
  codec: ["av1", "hevc", "h264", "other", "unknown"],
  audio: ["lossless", "surround", "stereo", "unknown"],
};

/** FE059: the buckets of one family in a fixed best-to-worst order with their share of files. */
export function familyBuckets(entry: StorageInsights["quality"][number], family: QualityFamily) {
  const buckets = entry.buckets.filter((bucket) => bucket.family === family);
  const rank = (label: string) => {
    const index = ORDER[family].indexOf(label);
    return index === -1 ? ORDER[family].length : index;
  };
  return buckets
    .sort((a, b) => rank(a.label) - rank(b.label))
    .map((bucket) => ({ ...bucket, share: entry.files > 0 ? bucket.files / entry.files : 0 }));
}

/** The visible label of a quality bucket. */
export function bucketLabel(family: QualityFamily, label: string): string {
  if (label === "unknown") return t("storageInsights.quality.unknown");
  if (family === "resolution") return label === "sd" ? t("storageInsights.quality.sd") : label;
  if (family === "hdr") return label === "dv" ? "Dolby Vision" : label === "hdr" ? "HDR" : "SDR";
  if (family === "codec") return label === "hevc" ? "HEVC (H.265)" : label === "h264" ? "H.264" : label === "av1" ? "AV1" : t("storageInsights.quality.other");
  return label === "lossless"
    ? t("storageInsights.quality.lossless")
    : label === "surround"
      ? t("storageInsights.quality.surround")
      : t("storageInsights.quality.stereo");
}

/** Short month label ("2026-03" → "mrt 26" in the UI locale). */
export function monthLabel(month: string, locale: string): string {
  const [year, m] = month.split("-").map(Number);
  if (!year || !m) return month;
  return new Intl.DateTimeFormat(locale, { month: "short", year: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(year, m - 1, 1)));
}
