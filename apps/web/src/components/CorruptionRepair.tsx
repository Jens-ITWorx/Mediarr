import { applicationReason } from "../i18n/application-message.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { Button } from "./ui/index.js";
import { IrreversibleActionDialog } from "./IrreversibleActionDialog.js";
import { t } from "../i18n/messages.js";

export interface CorruptionRepairReview {
  version: 1;
  assetId: string;
  owner: {
    kind: "movie" | "series";
    identityId: string;
    title: string;
    year: number | null;
    episode: { identityId: string; seasonNumber: number; episodeNumber: number } | null;
  };
  file: { domain: string | null; relativePath: string; sizeBytes: number };
  runtime: { canMutate: boolean; filesPlanOnly: boolean; reason: string | null };
  recycleRetentionDays: number;
  revision: string;
  reviewToken: string;
}

interface RepairResult {
  status: "removed" | "plan_only" | "reconciliation_required";
  filesRecycled: number;
  reason: string | null;
}

export function ownerLabel(owner: CorruptionRepairReview["owner"]): string {
  const year = owner.year ? ` (${owner.year})` : "";
  if (!owner.episode) return `${owner.title}${year}`;
  const s = String(owner.episode.seasonNumber).padStart(2, "0");
  const e = String(owner.episode.episodeNumber).padStart(2, "0");
  return `${owner.title}${year} · S${s}E${e}`;
}

export function repairOutcome(result: RepairResult): { tone: "success" | "warning"; text: string } {
  if (result.status === "removed")
    return {
      tone: "success",
      text: t("corruptionRepair.theCorruptFileWasRecycled"),
    };
  return {
    tone: "warning",
    text:
      applicationReason(result) ??
      (result.status === "plan_only"
        ? t("corruptionRepair.plannedOnlyNothingWasRecycled")
        : t("corruptionRepair.theRepairWasRefusedReview")),
  };
}

/** Review and confirm recycling one file with fresh corruption evidence (monitoring kept). */
export function CorruptionRepairButton({ assetId, label }: { assetId: string; label: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const review = useQuery({
    queryKey: ["corruption-repair-review", assetId],
    enabled: open,
    retry: false,
    queryFn: () =>
      api<CorruptionRepairReview>(
        `/library/integrity/corruption/${encodeURIComponent(assetId)}/repair-review`
      ),
  });
  const confirm = useMutation({
    mutationFn: (current: CorruptionRepairReview) =>
      api<RepairResult>(`/library/integrity/corruption/${encodeURIComponent(assetId)}/repair`, {
        method: "POST",
        body: JSON.stringify({
          version: 1,
          expectedRevision: current.revision,
          reviewToken: current.reviewToken,
        }),
      }),
  });
  const data = review.data;
  const outcome = confirm.data ? repairOutcome(confirm.data) : null;
  return (
    <>
      <Button onClick={() => setOpen(true)} aria-label={t("corruptionRepair.repair2", { label })}>{t("corruptionRepair.repair")}</Button>
      <IrreversibleActionDialog
        open={open}
        title={t("corruptionRepair.repairCorruptFile")}
        consequence={t("residual.the_corrupt_file_moves_to_the_recycle_bin_for_value0_8efa54", { value0: data?.recycleRetentionDays ?? 14 })}
        confirmLabel={data?.runtime.filesPlanOnly ? t("corruptionRepair.planRepair") : t("corruptionRepair.recycleAndReAcquire")}
        irreversible={false}
        pending={confirm.isPending}
        disabled={!data || !data.runtime.canMutate || confirm.isSuccess}
        onConfirm={() => data && confirm.mutate(data)}
        onClose={() => {
          setOpen(false);
          // Refresh only after closing: a repaired finding leaves the report, unmounting this row.
          if (confirm.isSuccess || confirm.isError) {
            void qc.invalidateQueries({ queryKey: ["corruption-repair-review", assetId] });
            void qc.invalidateQueries({ queryKey: ["integrity-report"] });
          }
          confirm.reset();
        }}
      >
        {review.isPending && <p role="status">{t("corruptionRepair.checkingTheFileAndIts")}</p>}
        {review.isError && (
          <p role="alert" className="text-danger">
            {review.error instanceof ApiRequestError
              ? review.error.message
              : t("corruptionRepair.theRepairCouldNotBe")}
          </p>
        )}
        {data && (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
            <dt className="text-ink-3">{t("corruptionRepair.item")}</dt>
            <dd className="text-ink">{ownerLabel(data.owner)}</dd>
            <dt className="text-ink-3">{t("corruptionRepair.file")}</dt>
            <dd className="break-all font-mono text-meta">
              {data.file.domain ? `${data.file.domain} · ` : ""}
              {data.file.relativePath} · {formatBytes(data.file.sizeBytes)}
            </dd>
            <dt className="text-ink-3">{t("corruptionRepair.evidence")}</dt>
            <dd>{t("corruptionRepair.aFullDecodeFoundErrors")}</dd>
          </dl>
        )}
        {data?.runtime.reason && (
          <p role="status" className="text-warning">
            {data.runtime.reason}
          </p>
        )}
        {confirm.isError && (
          <p role="alert" className="text-danger">
            {confirm.error instanceof ApiRequestError
              ? confirm.error.message
              : t("corruptionRepair.theRepairRequestFailed")}
          </p>
        )}
        {outcome && (
          <p role="status" className={outcome.tone === "success" ? "text-success" : "text-warning"}>
            {outcome.text}
          </p>
        )}
      </IrreversibleActionDialog>
    </>
  );
}
