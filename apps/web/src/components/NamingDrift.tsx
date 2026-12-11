import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { Button, SectionLabel } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface DriftPage {
  itemsScanned: number;
  filesScanned: number;
  drifted: number;
  needsReview: number;
  truncatedItems?: number;
  failedItems?: number;
  sample: { resourceRef: string; currentPath: string; proposedPath: string | null }[];
  nextCursor: string | null;
}

/**
 * On-demand naming drift check: Movie and Series files whose paths no longer match the saved
 * templates. Read-only and paged; each file is fixed through its item's reviewed rename.
 */
export function NamingDrift() {
  const [total, setTotal] = useState<{
    items: number;
    files: number;
    drifted: number;
    review: number;
    partial: number;
  } | null>(null);
  const [sample, setSample] = useState<DriftPage["sample"]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const check = useMutation({
    mutationFn: (from: string | null) =>
      api<DriftPage>(
        `/library/integrity/naming-drift${from ? `?cursor=${encodeURIComponent(from)}` : ""}`
      ),
    onSuccess: (page, from) => {
      setTotal((prior) => {
        const base =
          from && prior ? prior : { items: 0, files: 0, drifted: 0, review: 0, partial: 0 };
        return {
          items: base.items + page.itemsScanned,
          files: base.files + page.filesScanned,
          drifted: base.drifted + page.drifted,
          review: base.review + page.needsReview,
          partial: base.partial + (page.truncatedItems ?? 0) + (page.failedItems ?? 0),
        };
      });
      setSample((prior) => [...(from ? prior : []), ...page.sample].slice(0, 50));
      setCursor(page.nextCursor);
    },
  });
  const link = (resourceRef: string) => {
    const [kind, id] = resourceRef.split(":") as ["movie" | "series", string];
    return kind === "movie" ? (
      <Link to="/movie/$id" params={{ id }} className="text-accent underline">{t("namingDrift.openMovie")}</Link>
    ) : (
      <Link to="/series/$id" params={{ id }} className="text-accent underline">{t("namingDrift.openSeries")}</Link>
    );
  };
  return (
    <section className="mt-6 border-t border-rule pt-4">
      <SectionLabel
        trailing={
          <Button disabled={check.isPending} onClick={() => check.mutate(null)}>
            {check.isPending ? t("namingDrift.checking") : t("namingDrift.checkNamingDrift")}
          </Button>
        }
      >{t("namingDrift.namingDrift")}</SectionLabel>
      <p className="mt-1 text-ui text-ink-3">{t("namingDrift.comparesMovieAndSeriesFile")}</p>
      {check.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">{t("namingDrift.theNamingDriftCheckFailed", { message: check.error.message })}
        </p>
      )}
      {total && (
        <div role="status" className="mt-2 text-ui">
          <p>
            {(Boolean(total.files === 1) ? (Boolean(total.items === 1) ? t("namingDrift.ofFileInItemDiffer", { drifted: total.drifted, files: total.files, items: total.items, value: total.review ? t("residual.value0_need_review_before_a_rename_97c035", { value0: total.review }) : "", value2: total.partial
              ? t("residual.value0_item_value1_only_partly_checked_very_large_or_def7ec", { value0: total.partial, value1: total.partial === 1 ? t("studioPage.was") : t("studioPage.sWere") })
              : "", value3: cursor ? t("namingDrift.moreItemsRemain") : t("namingDrift.theWholeLibraryWasChecked") }) : t("namingDrift.ofFileInItemsDiffer", { drifted: total.drifted, files: total.files, items: total.items, value: total.review ? t("residual.value0_need_review_before_a_rename_97c035", { value0: total.review }) : "", value2: total.partial
              ? t("residual.value0_item_value1_only_partly_checked_very_large_or_def7ec", { value0: total.partial, value1: total.partial === 1 ? t("studioPage.was") : t("studioPage.sWere") })
              : "", value3: cursor ? t("namingDrift.moreItemsRemain") : t("namingDrift.theWholeLibraryWasChecked") })) : (Boolean(total.items === 1) ? t("namingDrift.ofFilesInItemDiffer", { drifted: total.drifted, files: total.files, items: total.items, value: total.review ? t("residual.value0_need_review_before_a_rename_97c035", { value0: total.review }) : "", value2: total.partial
              ? t("residual.value0_item_value1_only_partly_checked_very_large_or_def7ec", { value0: total.partial, value1: total.partial === 1 ? t("studioPage.was") : t("studioPage.sWere") })
              : "", value3: cursor ? t("namingDrift.moreItemsRemain") : t("namingDrift.theWholeLibraryWasChecked") }) : t("namingDrift.ofFilesInItemsDiffer", { drifted: total.drifted, files: total.files, items: total.items, value: total.review ? t("residual.value0_need_review_before_a_rename_97c035", { value0: total.review }) : "", value2: total.partial
              ? t("residual.value0_item_value1_only_partly_checked_very_large_or_def7ec", { value0: total.partial, value1: total.partial === 1 ? t("studioPage.was") : t("studioPage.sWere") })
              : "", value3: cursor ? t("namingDrift.moreItemsRemain") : t("namingDrift.theWholeLibraryWasChecked") })))}
          </p>
          {cursor && (
            <Button
              className="mt-2"
              disabled={check.isPending}
              onClick={() => check.mutate(cursor)}
            >
              {check.isPending ? t("namingDrift.checking") : t("namingDrift.checkTheNextItems")}
            </Button>
          )}
          {sample.length > 0 && (
            <ul className="mt-2 space-y-1 font-mono text-meta text-ink-2">
              {sample.map((row, index) => (
                <li key={`${row.resourceRef}:${index}`} className="break-all">
                  {row.currentPath} → {row.proposedPath ?? t("namingDrift.needsReview")} · {link(row.resourceRef)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
