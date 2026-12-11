import type { ActivityItem } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { activityOutcome } from "./activity-view.js";
import { csvCell } from "./csv.js";

/**
 * OP022: the filtered Activity history as CSV — title, item, representation, client, source,
 * outcome and times. Pure, so the quoting rules are testable without a browser.
 */

export { csvCell };

export function activityCsv(
  items: ReadonlyArray<
    Pick<
      ActivityItem,
      "entityTitle" | "entityRef" | "representation" | "client" | "source" | "phase" | "state" | "startedAt" | "completedAt"
    >
  >
): string {
  const header = [
    t("activityExport.col.title"),
    t("activityExport.col.item"),
    t("activityExport.col.representation"),
    t("activityExport.col.client"),
    t("activityExport.col.source"),
    t("activityExport.col.outcome"),
    t("activityExport.col.state"),
    t("activityExport.col.started"),
    t("activityExport.col.completed"),
  ];
  const lines = items.map((item) =>
    [
      item.entityTitle,
      item.entityRef,
      item.representation,
      item.client?.name ?? null,
      item.source,
      activityOutcome(item.phase).label,
      item.state,
      item.startedAt,
      item.completedAt,
    ]
      .map(csvCell)
      .join(",")
  );
  return [header.map(csvCell).join(","), ...lines].join("\r\n") + "\r\n";
}

/** The most rows one export collects, so a huge history cannot hang the tab. */
export const ACTIVITY_EXPORT_LIMIT = 2000;

export function activityExportFileName(now: Date = new Date()): string {
  return `mediarr-activity-${now.toISOString().slice(0, 10)}.csv`;
}
