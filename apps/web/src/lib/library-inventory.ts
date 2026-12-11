import { t } from "../i18n/messages.js";
import { api } from "./api.js";
import { libraryListParams } from "./video-library-filters.js";
import { csvLines } from "./csv.js";
import { LIST_PAGE_SIZE, type ListSearch } from "./library-list.js";

/**
 * FE042: the library as an inventory file — title, year, quality, size and when it was added —
 * for an insurer, a spreadsheet or a move. Built from the same list the page shows, with its
 * current search and filter, and never more than INVENTORY_LIMIT rows.
 */
export const INVENTORY_LIMIT = 20_000;

export interface InventoryRow {
  title: string;
  year: number | null;
  monitored: boolean;
  sizeBytes?: number | null;
  addedAt?: string | null;
  quality?: string | null;
  hasFile?: boolean;
  episodeCount?: number;
  episodeFileCount?: number;
}

const gib = (bytes: number | null | undefined): string | null =>
  bytes == null || !Number.isFinite(bytes) ? null : (bytes / 1024 ** 3).toFixed(2);

export function inventoryCsv(kind: "movie" | "series", rows: readonly InventoryRow[]): string {
  const header = [
    t("inventory.col.title"),
    t("inventory.col.year"),
    kind === "movie" ? t("inventory.col.quality") : t("inventory.col.episodes"),
    t("inventory.col.sizeGib"),
    t("inventory.col.added"),
    t("inventory.col.monitored"),
  ];
  const lines = rows.map((row) => [
    row.title,
    row.year,
    kind === "movie"
      ? (row.quality ?? (row.hasFile ? null : t("inventory.noFile")))
      : row.episodeCount != null
        ? `${row.episodeFileCount ?? 0}/${row.episodeCount}`
        : null,
    gib(row.sizeBytes),
    row.addedAt ? row.addedAt.slice(0, 10) : null,
    row.monitored ? t("inventory.yes") : t("inventory.no"),
  ]);
  return csvLines([header, ...lines]);
}

export function inventoryFileName(kind: "movie" | "series", now: Date = new Date()): string {
  return `mediarr-${kind === "movie" ? "movies" : "series"}-${now.toISOString().slice(0, 10)}.csv`;
}

/** Every row of a library list under the page's search and filter, page by page. */
export async function fetchInventory<T>(path: string, key: string, search: ListSearch, options: { signal?: AbortSignal; assertCurrent?: () => void; publicOnly?: boolean } = {}): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < INVENTORY_LIMIT; ) {
    options.signal?.throwIfAborted(); options.assertCurrent?.();
    const params = libraryListParams(search);
    if (options.publicOnly) params.set("publicOnly", "1");
    params.set("limit", String(LIST_PAGE_SIZE));
    params.set("offset", String(offset));
    const body = await api<Record<string, unknown>>(`${path}?${params.toString()}`, { ...(options.signal ? { signal: options.signal } : {}) });
    options.signal?.throwIfAborted(); options.assertCurrent?.();
    const page = (body[key] as T[] | undefined) ?? [];
    rows.push(...page);
    const total = Number(body.filteredTotal ?? body.total ?? 0);
    offset += page.length;
    if (page.length === 0 || offset >= total) break;
  }
  options.signal?.throwIfAborted(); options.assertCurrent?.();
  return rows.slice(0, INVENTORY_LIMIT);
}
