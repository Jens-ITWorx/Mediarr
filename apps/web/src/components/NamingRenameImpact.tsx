import { useEffect } from "react";
import { useMutation } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface NamingImpact {
  itemsScanned: number;
  complete: boolean;
  filesScanned: number;
  renamesBefore: number;
  renamesAfter: number;
  targetsChanged: number;
  needsReviewAfter: number;
}

export function describeNamingImpact(impact: NamingImpact): string {
  const scope = impact.complete
    ? t("namingRenameImpact.fileSInTheLibrary", { filesScanned: impact.filesScanned })
    : t("namingRenameImpact.theFirstItemSFile", { itemsScanned: impact.itemsScanned, filesScanned: impact.filesScanned });
  if (impact.targetsChanged === 0) return t("namingRenameImpact.noFileNameWouldChange", { scope });
  return t("namingRenameImpact.fileNameSWouldChange", { targetsChanged: impact.targetsChanged, scope, needsReviewAfter: impact.needsReviewAfter });
}

/** Change Planner: how a draft Movie/Series template would change file names, before saving. */
export function NamingRenameImpact({
  templateKey,
  template,
}: {
  templateKey: string;
  template: string;
}) {
  const estimate = useMutation({
    mutationFn: () =>
      api<{ impact: { naming: NamingImpact } }>("/operations/changes/plan-naming", {
        method: "POST",
        body: JSON.stringify({ templates: { [templateKey]: template } }),
      }),
  });
  // An estimate describes one draft; editing it clears the result.
  const { reset } = estimate;
  useEffect(() => reset(), [templateKey, template, reset]);
  return (
    <div className="py-1">
      <Button onClick={() => estimate.mutate()} disabled={estimate.isPending || !template.trim()}>
        {estimate.isPending ? t("namingRenameImpact.estimating") : t("namingRenameImpact.estimateRenameImpact")}
      </Button>
      {estimate.isSuccess && (
        <p role="status" className="mt-1 text-ui text-ink-2">
          {describeNamingImpact(estimate.data.impact.naming)}
        </p>
      )}
      {estimate.isError && (
        <p role="alert" className="mt-1 text-ui text-danger">
          {estimate.error instanceof ApiRequestError
            ? estimate.error.message
            : t("namingRenameImpact.theRenameImpactCouldNot")}
        </p>
      )}
    </div>
  );
}
