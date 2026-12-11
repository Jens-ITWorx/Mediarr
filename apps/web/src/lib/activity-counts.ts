import { t } from "../i18n/messages.js";

/** OP012 / OP014: a bounded count from /activity/counts; `more` = more than `count`. */
export interface BoundedCount {
  count: number;
  more: boolean;
}

/** "7" or "500+" for a tab label. */
export function countLabel(value: BoundedCount | undefined): string | null {
  if (!value) return null;
  return value.more ? `${value.count}+` : String(value.count);
}

/** The counts request for the same filters as the list (no paging, no order). */
export function countsQuery(listQuery: string): string {
  const params = new URLSearchParams(listQuery);
  params.delete("limit");
  params.delete("cursor");
  params.delete("order");
  return params.toString();
}

/**
 * OP014: "1–50 of 312" for the current page; "of more than 500" when the count is bounded; null
 * when nothing is shown or the count is unknown, so the page keeps its plain page number.
 */
export function pageRangeText(page: number, pageSize: number, shown: number, total: BoundedCount | undefined): string | null {
  if (!total || shown === 0) return null;
  const start = (page - 1) * pageSize + 1;
  const end = start + shown - 1;
  return total.more
    ? t("activityCounts.rangeMore", { start, end, total: total.count })
    : t("activityCounts.range", { start, end, total: Math.max(total.count, end) });
}
