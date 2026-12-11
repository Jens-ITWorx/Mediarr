import { ACTIVE_GRAB_STATUSES, type DownloadRow } from "@mediarr/contracts/list-responses";
import { useEffect, useReducer } from "react";
import { formatDateTime } from "../lib/format.js";
import { readDownloadCategoryDrift, readDownloadDestination } from "../lib/download-readiness.js";
import { t } from "../i18n/messages.js";
export function DownloadReadinessFacts({ row }: { row: Pick<DownloadRow, "status" | "plannedDestination" | "categoryDrift"> }) {
  const active = (ACTIVE_GRAB_STATUSES as readonly string[]).includes(row.status), [, refresh] = useReducer(value => value + 1, 0);
  const observedAt = row.categoryDrift?.observedAt ?? null;
  useEffect(() => {
    if (!active || !observedAt) return;
    const observed = Date.parse(observedAt), now = Date.now(), remaining = observed + 600_000 - now;
    if (!Number.isFinite(observed) || observed > now || remaining <= 0) return;
    const timer = window.setTimeout(refresh, remaining + 1);
    return () => window.clearTimeout(timer);
  }, [active, observedAt]);
  if (!active) return null;
  const destination = readDownloadDestination(row.plannedDestination), category = readDownloadCategoryDrift(row.categoryDrift);
  return <>
    {row.plannedDestination && <p className="mt-0.5 break-words text-meta text-ink-3">{destination?.state === "planned" ? <><span className="text-ink-2">→ {destination.rootLabel ?? t("downloadReadiness.registeredRoot")} / {destination.relativeFolder}</span> · {t("downloadReadiness.titleFolderOnly")}</> : <>{t("downloadReadiness.destinationUnknown")}{destination?.reason ? ` · ${t(`downloadReadiness.destination.${destination.reason}`)}` : ""}</>}</p>}
    {row.categoryDrift && category?.state !== "match" && <p className={`mt-0.5 break-words text-meta ${category?.state === "changed" ? "text-warning" : "text-ink-3"}`}>{category?.state === "changed" ? <><span className="font-medium">{t("downloadReadiness.categoryChanged")}</span> · {t("downloadReadiness.categoryComparison", { expected: category.expected === null || category.expected === "" ? t("downloadReadiness.noConfiguredCategory") : category.expected, reported: category.reported === "" ? t("downloadReadiness.clearedCategory") : category.reported ?? t("status.unknown") })}{category.observedAt ? ` · ${formatDateTime(category.observedAt)}` : ""}</> : <>{t("downloadReadiness.categoryUnknown")}{category?.reason ? ` · ${t(`downloadReadiness.category.${category.reason}`)}` : ""}</>}</p>}
  </>;
}
